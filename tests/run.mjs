import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { testResourceHealth } from './resourceHealth.mjs';
import { runImportWorkflowRegressions } from './importWorkflowRegressions.mjs';
import { calculateAmount, hasMissingPrice } from '../assets/utils/costing.js?v=6.15';
import { formatCurrency, normalizeCurrency, sumByCurrency } from '../assets/utils/currency.js?v=6.15';
import { buildQuotaExportRows, decodeCsvBuffer, detectCombinedNameFeatureMeta, detectRowKind, exportBOQExcel, exportImportTemplate, parseImportFile, QUOTA_EXPORT_HEADERS, quotaExportRows, rowToBOQ, rowToQuotaItem, rowsFromSheetMatrix, summarizeSheetMatrices } from '../assets/data/excel.js?v=6.15';
import { buildHeaderTree, classifyImportRow, detectImportRegions, expandMergedHeaderGrid } from '../assets/data/importEngine.js?v=6.15';
import { applyMappingTemplate, buildImportColumnMapping, buildImportMapping, matchMappingTemplate, resolveImportPricing } from '../assets/services/importMappingService.js?v=6.15';
import { getImportSchema, normalizeImportDate, normalizeImportNumber } from '../assets/services/importSchemaService.js?v=6.15';
import { analyzeImport, commitImport, detectProjectBoqRegionKind, isImportFieldRequired, mergeCommitRows, reviewResourceImport } from '../assets/services/importWorkflowService.js?v=6.15';
import { createMappingTemplate, deleteMappingTemplate, listMappingTemplates, saveMappingTemplate } from '../assets/services/importMappingTemplateService.js?v=6.15';
import { findDuplicateLibraryItem, normalizeLibraryItem } from '../assets/services/boqLibraryService.js?v=6.15';
import { createHierarchicalRecognitionRequest, createRecognitionRequest, createImportQualityReviewRequest, createRegionRecognitionRequest, validateColumnRecognitionPayload, validateImportQualityReviewPayload, validateRecognitionPayload, validateRegionRecognitionPayload } from '../assets/services/aiImportRecognitionService.js?v=6.15';
import { applyHierarchicalTemplate, getImportBlockingReasons, normalizeWizardStep, splitImportedNameFeature, summarizeImportSheets } from '../assets/views/aiImportWizard.js?v=6.15';
import { normalizeHubImportResult } from '../assets/views/importer.js?v=6.15';
import { applyLibraryAISuggestions, buildLibraryEditPayload, buildLibraryMetricCards, getLibraryDetailSummary } from '../assets/views/boqLibrary.js?v=6.15';
import { ICONS, ICON_TONES, getIcon } from '../assets/utils/icons.js?v=6.15';
import { AI_SYSTEM_PROMPT_PRESETS, DEFAULT_AI_SYSTEM_PROMPT, getAIConfig, getAISystemPromptPreset, restoreBackupSafeAIConfig, toBackupSafeAIConfig } from '../assets/services/aiService.js?v=6.15';
import { buildSystemPromptGenerationMessages, parseSystemPromptDraft } from '../assets/services/aiPromptService.js?v=6.15';
import { testMaterialEquipmentDomain } from './materialEquipmentDomain.mjs';
import { testResourceWorkbench } from './resourceWorkbench.mjs';
import { testResourceAttachments } from './resourceAttachments.mjs';
import { testBackupService } from './backupService.mjs';
import { testQuotaBoqIntegration } from './quotaBoqIntegration.mjs';
import { testBoqQuotaRelations } from './boqQuotaRelations.mjs';
import { testFinalFixes } from './finalFixes.mjs';
import { testAiCopilot, testAiSessionPersistence } from './aiCopilot.mjs';
import { testCostEstimationMath, testCostEstimationPersistence, testCostWorkbookMatchesCurrentQuantity } from './costEstimation.mjs';
import { testIndicatorAggregation } from './indicatorAggregation.mjs';
import { effectiveSpecialty, specialtyMatchLabel, specialtyRank } from '../assets/utils/specialty.js?v=6.15';
import { paginateQuotas, quotaPageTokens } from '../assets/views/quota.js?v=6.15';

function testCosting() {
  assert.equal(calculateAmount(10, 25, 1.08), 270);
  assert.equal(calculateAmount('', 25, 1), 0);
  assert.equal(calculateAmount(10, 0, 1), 0);
  assert.equal(hasMissingPrice(0), true);
  assert.equal(hasMissingPrice(''), true);
  assert.equal(hasMissingPrice(1), false);
}

function testSpecialtyMatching() {
  const project = { specialty: '装饰装修' };
  assert.equal(effectiveSpecialty({}, project), '装饰装修');
  assert.equal(effectiveSpecialty({ specialty: '土建建筑' }, project), '土建建筑');
  assert.equal(specialtyRank({ specialty: '装饰装修' }, '装饰装修'), 2);
  assert.equal(specialtyRank({}, '装饰装修'), 1, '旧数据应作为通用定额保留');
  assert.equal(specialtyRank({ specialty: '土建建筑' }, '装饰装修'), 0);
  assert.match(specialtyMatchLabel({ specialty: '土建建筑' }, '装饰装修'), /跨专业候选/);
}

function testQuotaPagination() {
  const rows = Array.from({ length: 45 }, (_, index) => ({ id: String(index + 1) }));
  const first = paginateQuotas(rows, 1);
  assert.deepEqual({ total: first.total, page: first.page, totalPages: first.totalPages, start: first.start, end: first.end }, { total: 45, page: 1, totalPages: 3, start: 1, end: 20 });
  assert.equal(first.rows.length, 20);
  assert.equal(first.rows[0].id, '1');
  const last = paginateQuotas(rows, 99);
  assert.deepEqual({ page: last.page, totalPages: last.totalPages, start: last.start, end: last.end }, { page: 3, totalPages: 3, start: 41, end: 45 });
  assert.equal(last.rows.length, 5);
  assert.deepEqual(quotaPageTokens(1, 25), [1, 2, 'ellipsis', 25]);
  assert.deepEqual(quotaPageTokens(12, 25), [1, 'ellipsis', 11, 12, 13, 'ellipsis', 25]);
  assert.deepEqual(quotaPageTokens(25, 25), [1, 'ellipsis', 24, 25]);
  assert.deepEqual(quotaPageTokens(3, 5), [1, 2, 3, 4, 5]);
}

function testProjectCurrencies() {
  assert.equal(normalizeCurrency('usd'), 'USD');
  assert.equal(normalizeCurrency('unknown'), 'CNY');
  assert.equal(formatCurrency(12.5, 'USD'), '$ 12.50');
  assert.equal(formatCurrency(12.5, 'IQD'), 'IQD 13');
  assert.deepEqual(sumByCurrency([
    { currency: 'CNY', amount: 10 }, { currency: 'USD', amount: 5 }, { currency: 'CNY', amount: 3 },
  ]), [{ currency: 'CNY', amount: 13 }, { currency: 'USD', amount: 5 }]);
}

function testBackupSafeAIConfig() {
  const safe = toBackupSafeAIConfig({
    provider: 'openai', base_url: 'https://example.com/v1', model: 'gpt-test', system: 'test', api_key: 'secret-key', ignored: 'x',
  });
  assert.deepEqual(safe, { provider: 'openai', base_url: 'https://example.com/v1', model: 'gpt-test', system: 'test' });
  const restored = restoreBackupSafeAIConfig(
    { ...safe, api_key: 'backup-key' },
    { provider: 'deepseek', base_url: 'https://api.deepseek.com/v1', model: 'deepseek-chat', system: 'old', api_key: 'device-key' },
  );
  assert.equal(restored.provider, 'openai');
  assert.equal(restored.api_key, 'device-key');
}

function testAISystemPromptPresets() {
  assert.equal(getAISystemPromptPreset(), DEFAULT_AI_SYSTEM_PROMPT);
  assert.equal(getAISystemPromptPreset('unknown'), DEFAULT_AI_SYSTEM_PROMPT);
  assert.equal(AI_SYSTEM_PROMPT_PRESETS.review.prompt.includes('报价审查'), true);
  assert.equal(AI_SYSTEM_PROMPT_PRESETS.knowledge.prompt.includes('资料'), true);
  assert.equal(DEFAULT_AI_SYSTEM_PROMPT.includes('不虚构价格'), true);
  assert.equal(DEFAULT_AI_SYSTEM_PROMPT.includes('建议动作：'), true);
}

function testLegacyDefaultSystemPromptMigration() {
  const originalLocalStorage = globalThis.localStorage;
  globalThis.localStorage = {
    getItem: () => JSON.stringify({ system: '你是工程造价专家和报价审核助手。基于「企业定额库」「项目清单」「报价版本」「指标库」回答用户问题。先给结论，再给数据依据、风险提示和建议动作；样本不足或缺单价时必须说明。' }),
    setItem: () => {},
  };
  assert.equal(getAIConfig().system, DEFAULT_AI_SYSTEM_PROMPT);
  globalThis.localStorage = {
    getItem: () => JSON.stringify({ system: '我自己的提示词' }),
    setItem: () => {},
  };
  assert.equal(getAIConfig().system, '我自己的提示词');
  globalThis.localStorage = originalLocalStorage;
}

function testSystemPromptGenerationContract() {
  const messages = buildSystemPromptGenerationMessages({
    scenario: '污水厂投标报价复核', focus: '漏项与异常工程量', responseStyle: 'concise',
  });
  assert.equal(messages.length, 2);
  assert.equal(messages[1].content.includes('污水厂投标报价复核'), true);
  assert.equal(messages[1].content.includes('当前提示词'), false);
  const withBase = buildSystemPromptGenerationMessages({ scenario: '资料整理', basePrompt: '已有提示词' });
  assert.equal(withBase[1].content.includes('已有提示词'), true);
  assert.throws(() => buildSystemPromptGenerationMessages({ scenario: '' }), /工作场景/);
  assert.equal(parseSystemPromptDraft('```json\n{"prompt":"新的提示词"}\n```'), '新的提示词');
  assert.throws(() => parseSystemPromptDraft('{"summary":"缺少草案"}'), /未返回/);
}

function testExcelRows() {
  const quotaRow = {
    专业: '土建建筑',
    清单名称: 'C30 满堂基础',
    项目特征: '混凝土强度等级：C30',
    单位: 'm³',
    综合单价: '520.5',
  };
  assert.equal(detectRowKind(quotaRow), 'quota');
  const quota = rowToQuotaItem(quotaRow);
  assert.equal(quota.name, 'C30 满堂基础');
  assert.equal(quota.priceTotal, 520.5);
  assert.equal(quota.priceMissing, false);
  assert.equal(quota.specialty, '土建建筑');
  assert.equal(quota.category, '混凝土与钢筋');

  const exportRows = quotaExportRows([{
    specialty: '装饰装修', category: '油漆', code: 'Q-01', name: '油漆施工', feature: '墙面', unit: 'm²', priceTotal: 36,
    useBreakdown: true, breakdown: { 人工: 20, 材料: 16 }, tags: ['油漆', '内墙'],
  }]);
  assert.equal(QUOTA_EXPORT_HEADERS.includes('专业'), true);
  assert.equal(exportRows[0][0], '装饰装修');
  assert.equal(exportRows[0][9], '是');

  const missingPriceQuota = rowToQuotaItem({ 清单名称: '缺价项', 单位: 'm²', 综合单价: '' });
  assert.equal(missingPriceQuota.priceMissing, true);

  const boqRow = {
    项目编码: '0101',
    项目名称: '防水卷材',
    计量单位: 'm²',
    工程数量: '12',
    综合单价: '30',
  };
  assert.equal(detectRowKind(boqRow), 'boq');
  const boq = rowToBOQ(boqRow, 'p1');
  assert.equal(boq.projectId, 'p1');
  assert.equal(boq.amount, 360);
  assert.equal(boq.priceMissing, false);

  const combinedBoq = rowToBOQ({
    项目编码: '0102',
    '项目名称\n项目特征': '钢管内填芯\n1、混凝土灌芯长度:1.5m\n2、砼强度:C40',
    计量单位: 'm3',
    工程数量: '3.4',
    综合单价: '',
  }, 'p1');
  assert.equal(detectRowKind({ 项目编码: '0102', '项目名称\n项目特征': '钢管内填芯' }), 'boq');
  assert.equal(combinedBoq.name, '钢管内填芯');
  assert.equal(combinedBoq.feature.includes('混凝土灌芯长度'), true);
  assert.equal(combinedBoq.qty, 3.4);
  assert.equal(combinedBoq.priceMissing, true);

  const nameColumnBoq = rowToBOQ({
    名称: '截桩',
    '项目名称\n项目特征': '截桩\n1、桩类型:预应力混凝土空心方桩',
    计量单位: '根',
    工程数量: '50',
  }, 'p1');
  assert.equal(detectRowKind({ 名称: '截桩', '项目名称\n项目特征': '截桩' }), 'boq');
  assert.equal(nameColumnBoq.name, '截桩');
  assert.equal(nameColumnBoq.feature.includes('桩类型'), true);
  assert.equal(nameColumnBoq.unit, '根');
}

function testQuotaExportRows() {
  const rows = buildQuotaExportRows([{
    code: 'Q-001', category: '土石方与支护', name: '人工挖一般土方', feature: '三类土', work: '人工开挖', rule: '按体积计算', unit: 'm³',
    priceTotal: 20, priceMissing: false, tags: ['土方', '人工'], breakdown: { 人工: 12, 机械: 0, 材料: 0 }, useBreakdown: true,
  }, {
    name: '待补价项', unit: '项', priceTotal: 0, priceMissing: true,
  }]);
  assert.deepEqual(rows[0], ['分类', '定额编码', '清单名称', '项目特征', '工作内容', '工程量计算规则', '单位', '综合单价', '价格状态', '关键词', '综合单价组成']);
  assert.deepEqual(rows[1], ['土石方与支护', 'Q-001', '人工挖一般土方', '三类土', '人工开挖', '按体积计算', 'm³', 20, '已有单价', '土方、人工', '人工：12；机械：0；材料：0']);
  assert.equal(rows[2][8], '缺单价');
}

function testImportMapping() {
  const mapped = buildImportMapping([
    '序号', '项目名称', '项目特征', '计量单位', '工程量（m3）', '综合单价（含税）', '合价（元）',
  ], [{
    序号: '1',
    项目名称: '池壁混凝土',
    项目特征: 'C30，抗渗等级 P8',
    计量单位: 'm3',
    '工程量（m3）': '12.5',
    '综合单价（含税）': '680',
    '合价（元）': '8500',
  }]);
  assert.equal(mapped.mapping.name, '项目名称');
  assert.equal(mapped.mapping.qty, '工程量（m3）');
  assert.equal(mapped.mapping.unitPrice, '综合单价（含税）');
  assert.equal(mapped.mapping.amount, '合价（元）');
  assert.equal(mapped.mapping.qty === '序号', false);
  assert.equal(mapped.fields.qty.confidence, 'high');

  const noPrice = buildImportMapping(['序号', '项目名称', '数量(暂估)', '单位'], [{
    序号: '1',
    项目名称: '临时排水',
    '数量(暂估)': '3',
    单位: '项',
  }]);
  assert.equal(noPrice.mapping.qty, '数量(暂估)');
  assert.equal(noPrice.mapping.unitPrice, '');
  assert.equal(noPrice.fields.unitPrice.status, 'missing');

  const combined = buildImportMapping(['项目名称\n项目特征', '单位', '工程数量'], [{
    '项目名称\n项目特征': '钢筋混凝土池壁\n厚度 300mm',
    单位: 'm3',
    工程数量: '5',
  }]);
  assert.equal(combined.mapping.name, '项目名称\n项目特征');
  assert.equal(combined.mapping.feature, '项目名称\n项目特征');
  assert.equal(combined.mapping.qty, '工程数量');
}

function testMappingTemplates() {
  const storage = memoryStorage();
  const base = createMappingTemplate({
    name: '污水工程清单',
    scope: 'global',
    mapping: { name: '项目名称', unit: '单位', qty: '工程量', unitPrice: '综合单价' },
    fixedValues: { process: '土建工程' },
    amountRule: 'calculated',
  });
  saveMappingTemplate(base, { storage });
  assert.equal(listMappingTemplates({ projectId: 'p-1' }, { storage }).length, 1);
  assert.throws(() => saveMappingTemplate({ ...base, id: undefined }, { storage }), /同名模板/);

  const projectTemplate = createMappingTemplate({
    name: '污水工程清单', scope: 'project', projectId: 'p-1', mapping: { name: '名称' },
  });
  saveMappingTemplate(projectTemplate, { storage });
  assert.equal(listMappingTemplates({ projectId: 'p-1' }, { storage }).length, 2);
  assert.equal(listMappingTemplates({ projectId: 'p-2' }, { storage }).length, 1);

  const match = matchMappingTemplate(base, ['序号', '项目名称', '单位', '工程量（m3）', '综合单价（含税）']);
  assert.equal(match.status, 'recommended');
  assert.equal(match.matchedFields.includes('qty'), true);
  const partial = matchMappingTemplate(base, ['项目名称', '单位']);
  assert.equal(partial.status, 'partial');
  assert.equal(partial.missingSources.includes('工程量'), true);
  const applied = applyMappingTemplate(base, ['项目名称', '单位', '工程量（m3）', '综合单价（含税）'], [{
    项目名称: '池壁', 单位: 'm3', '工程量（m3）': '12', '综合单价（含税）': '680',
  }]);
  assert.equal(applied.mapping.qty, '工程量（m3）');
  assert.equal(applied.fields.qty.status, 'template');
  assert.equal(applied.fixedValues.process, '土建工程');
  assert.equal(applied.amountRule, 'calculated');
  deleteMappingTemplate(projectTemplate.id, { storage });
  assert.equal(listMappingTemplates({ projectId: 'p-1' }, { storage }).length, 1);

  const legacyStorage = memoryStorage();
  legacyStorage.setItem('costdb_import_mapping_templates_v1', JSON.stringify([{ id: 'legacy', name: '旧模板', scope: 'global', mapping: { name: '项目名称' } }]));
  const migrated = listMappingTemplates({}, { storage: legacyStorage })[0];
  assert.equal(migrated.version, 2);
  assert.equal(migrated.targetType, 'project_boq');
  assert.deepEqual(migrated.columnPaths, {});

  const hierarchical = applyHierarchicalTemplate({
    mapping: { name: '名称', unitPrice: '单价' },
    columnPaths: { name: '项目>名称', unitPrice: '综合单价组成>材料费>单价' },
    fixedValues: { process: '土建' },
  }, [
    { id: 'c0', displayName: '项目 / 名称', leafName: '名称', normalizedPath: ['项目', '名称'] },
    { id: 'c1', displayName: '综合单价组成 / 材料费 / 单价', leafName: '单价', normalizedPath: ['综合单价组成', '材料费', '单价'] },
    { id: 'c2', displayName: '综合单价组成 / 人工费 / 单价', leafName: '单价', normalizedPath: ['综合单价组成', '人工费', '单价'] },
  ]);
  assert.equal(hierarchical.mapping.name, 'c0');
  assert.equal(hierarchical.mapping.unitPrice, 'c1');
  assert.deepEqual(hierarchical.fixedValues, { process: '土建' });
}

function testImportPricingRules() {
  assert.deepEqual(resolveImportPricing({ qty: 10, unitPrice: 25 }), {
    qty: 10, unitPrice: 25, sourceAmount: null, calculatedAmount: 250, amount: 250, derivedUnitPrice: false,
  });
  assert.equal(resolveImportPricing({ qty: 10, unitPrice: 25, amount: 260, amountRule: 'sourceAmount' }).amount, 260);
  const derived = resolveImportPricing({ qty: 8, amount: 400, amountRule: 'deriveUnitPrice' });
  assert.equal(derived.unitPrice, 50);
  assert.equal(derived.amount, 400);
  assert.equal(resolveImportPricing({ qty: 0, amount: 400, amountRule: 'deriveUnitPrice' }).unitPrice, 0);
}

function testBoqLibraryItemIdentity() {
  const existing = [
    { id: 'a', code: '030101001001', name: '土方开挖', feature: '三类土', unit: 'm³' },
    { id: 'b', code: '', name: '钢筋混凝土池壁', feature: 'C30 P6', unit: 'm³' },
  ];
  assert.equal(findDuplicateLibraryItem(existing, { code: '030101001001', name: '别名', feature: '', unit: '项' }).id, 'a');
  assert.equal(findDuplicateLibraryItem(existing, { code: '', name: '钢筋混凝土池壁', feature: 'C30 P6', unit: 'm³' }).id, 'b');
  assert.equal(findDuplicateLibraryItem(existing, { code: '', name: '钢筋混凝土池壁', feature: 'C35', unit: 'm³' }), null);

  const item = normalizeLibraryItem({ name: '池壁', unit: 'm3', defaultQty: '12.5', quotaItemIds: 'q-1' });
  assert.equal(item.status, 'active');
  assert.equal(item.defaultQty, 12.5);
  assert.deepEqual(item.quotaItemIds, ['q-1']);
}

function testBoqLibraryEditPayload() {
  const existing = {
    id: 'library-1', createdAt: '2026-01-01T00:00:00.000Z', referenceCount: 3,
    lastReferencedAt: '2026-07-01T00:00:00.000Z', lastReferencedProjectName: '一期工程',
  };
  const payload = buildLibraryEditPayload(existing, {
    code: ' 030101001001 ', name: ' 土方开挖 ', feature: ' 三类土 ', unit: ' m³ ', defaultQty: '120',
    major: '水处理工程', scope: '市政污水处理工程', structureGroup: '土建', source: '系统示例',
    version: 'v1.1', status: 'inactive', note: '已复核', quotaItemIds: ['q-1', 'q-1', 'q-2'],
  });
  assert.equal(payload.id, existing.id);
  assert.equal(payload.createdAt, existing.createdAt);
  assert.equal(payload.referenceCount, existing.referenceCount);
  assert.equal(payload.lastReferencedAt, existing.lastReferencedAt);
  assert.equal(payload.lastReferencedProjectName, existing.lastReferencedProjectName);
  assert.equal(payload.name, '土方开挖');
  assert.equal(payload.defaultQty, 120);
  assert.deepEqual(payload.quotaItemIds, ['q-1', 'q-2']);
}

function memoryStorage() {
  const data = new Map();
  return {
    getItem: key => data.get(key) || null,
    setItem: (key, value) => data.set(key, String(value)),
    removeItem: key => data.delete(key),
  };
}

function testSheetHeaderDetection() {
  const rows = rowsFromSheetMatrix([
    ['产品水池扩建工程量清单'],
    ['项目名称', '', '工程量', '综合单价'],
    ['', '项目特征', 'm3', '含税'],
    ['池壁混凝土', 'C30，抗渗 P8', 12.5, 680],
  ]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].项目名称, '池壁混凝土');
  assert.equal(rows[0].项目特征, 'C30，抗渗 P8');
  assert.equal(rows[0]['工程量 m3'], 12.5);
  assert.equal(rows[0]['综合单价 含税'], 680);
  assert.throws(() => rowsFromSheetMatrix([['产品水池扩建工程'], ['说明：请填写完整']]), /未能识别/);
}

function testMergedHeaderTreeAndRegions() {
  const matrix = [
    ['污水厂工程量清单', '', '', '', '', '', ''],
    ['项目信息', '', '', '费用构成', '', '', ''],
    ['序号', '名称特征', '', '人工费', '', '材料费', ''],
    ['', '项目名称', '项目特征', '单价', '合价', '单价', '合价'],
    [1, '池壁混凝土', 'C30 P8', 120, 1200, 680, 6800],
    [2, '池底混凝土', 'C35 P8', 130, 1300, 700, 7000],
    ['', '合计', '', '', 2500, '', 13800],
    ['序号', '项目名称', '项目特征', '人工单价', '人工合价', '材料单价', '材料合价'],
    [3, '池顶混凝土', 'C30', 110, 1100, 650, 6500],
  ];
  const merges = [
    { s: { r: 0, c: 0 }, e: { r: 0, c: 6 } },
    { s: { r: 1, c: 0 }, e: { r: 1, c: 2 } },
    { s: { r: 1, c: 3 }, e: { r: 1, c: 6 } },
    { s: { r: 2, c: 0 }, e: { r: 3, c: 0 } },
    { s: { r: 2, c: 1 }, e: { r: 2, c: 2 } },
    { s: { r: 2, c: 3 }, e: { r: 2, c: 4 } },
    { s: { r: 2, c: 5 }, e: { r: 2, c: 6 } },
  ];

  const expanded = expandMergedHeaderGrid(matrix, merges, 1, 3);
  assert.equal(expanded.grid[1][4], '费用构成');
  assert.equal(expanded.grid[2][0], '序号');

  const header = buildHeaderTree({ sheetName: '清单', regionId: '清单:1', matrix, merges, headerStart: 1, headerEnd: 3 });
  assert.equal(header.columns.length, 7);
  assert.equal(header.columns[3].displayName, '费用构成 / 人工费 / 单价');
  assert.equal(header.columns[5].displayName, '费用构成 / 材料费 / 单价');
  assert.notEqual(header.columns[3].id, header.columns[5].id);

  const metadataHeader = buildHeaderTree({
    sheetName: '其他项目费', regionId: 'other:1',
    matrix: [['工程名称：土建工程', '', ''], ['序号', '项目名称', '金额(元)']],
    merges: [{ s: { r: 0, c: 0 }, e: { r: 0, c: 1 } }], headerStart: 0, headerEnd: 1,
  });
  assert.equal(metadataHeader.columns[0].displayName, '序号');
  assert.equal(metadataHeader.columns[1].displayName, '项目名称');

  const regions = detectImportRegions({ sheets: [{ name: '清单', matrix, merges, hidden: false }] });
  assert.equal(regions.length >= 2, true);
  assert.equal(regions[0].columns.some(column => column.path.length >= 3), true);
  assert.equal(regions.flatMap(region => region.rows).some(row => row.sourceRow === 6), false);

  const englishResource = detectImportRegions({ sheets: [{
    name: 'Materials', hidden: false, merges: [],
    matrix: [['name', 'specModel', 'unit', 'unitPrice'], ['PAC', '25kg/bag', 'kg', 2.8]],
  }] }, { schema: getImportSchema('material') });
  assert.equal(englishResource.length, 1);
  assert.equal(englishResource[0].rows.length, 1);
  assert.equal(englishResource[0].columns[0].leaf, 'name');

  const cityValuesAreNotHeaders = detectImportRegions({ sheets: [{
    name: 'MaterialCities', hidden: false, merges: [],
    matrix: [
      ['name', 'unit', 'province', 'city'],
      ['PAC', 'kg', '北京市', '北京市'],
      ['PAM', 'kg', '上海市', '上海市'],
      ['石灰', 't', '广东省', '广州市'],
    ],
  }] }, { schema: getImportSchema('material') });
  assert.equal(cityValuesAreNotHeaders.length, 1);
  assert.equal(cityValuesAreNotHeaders[0].rows.length, 3);

  const manualFallback = detectImportRegions({ sheets: [{
    name: '自定义资料', hidden: false, merges: [],
    matrix: [['对象描述', '计价口径'], ['池壁施工', '包工包料']],
  }] }, { schema: getImportSchema('project_boq') });
  assert.equal(manualFallback.length, 1);
  assert.equal(manualFallback[0].confidence, 'low');
  assert.equal(manualFallback[0].manualRequired, true);

  const standardBoqMatrix = [
    ['E.1 分部分项工程量清单计价表', '', '', '', '', '', '', '', '', '', ''],
    ['工程名称：土建工程', '', '', '', '', '', '', '', '', '', ''],
    ['序号', '项目编码', '项目名称', '项目特征描述', '计量单位', '工程量', '金额（元）', '', '', '', ''],
    ['', '', '', '', '', '', '综合单价', '合价', '其中', '', ''],
    ['', '', '', '', '', '', '', '', '定额人工费', '定额机械费', '暂估价'],
    ['', '0101', '土石方工程', '', '', '', '', '', '', '', ''],
    ['1', '010101001001', '平整场地', '土壤类别：现场现状土', 'm2', '2700', '', '', '', '', ''],
    ['', '', '分部小计', '', '', '', '', '', '', '', ''],
    ['', '0102', '地基处理与边坡支护工程', '', '', '', '', '', '', '', ''],
    ['2', '010202007001', '抗浮锚杆', '钻孔深度：6m', '根', '10', '', '', '', '', ''],
  ];
  const standardBoqMerges = [
    { s: { r: 0, c: 0 }, e: { r: 0, c: 10 } },
    { s: { r: 1, c: 0 }, e: { r: 1, c: 10 } },
    { s: { r: 2, c: 0 }, e: { r: 4, c: 0 } },
    { s: { r: 2, c: 1 }, e: { r: 4, c: 1 } },
    { s: { r: 2, c: 2 }, e: { r: 4, c: 2 } },
    { s: { r: 2, c: 3 }, e: { r: 4, c: 3 } },
    { s: { r: 2, c: 4 }, e: { r: 4, c: 4 } },
    { s: { r: 2, c: 5 }, e: { r: 4, c: 5 } },
    { s: { r: 2, c: 6 }, e: { r: 2, c: 10 } },
    { s: { r: 3, c: 8 }, e: { r: 3, c: 10 } },
    { s: { r: 5, c: 2 }, e: { r: 5, c: 3 } },
    { s: { r: 7, c: 2 }, e: { r: 7, c: 3 } },
    { s: { r: 8, c: 2 }, e: { r: 8, c: 3 } },
  ];
  const standardBoqRegions = detectImportRegions({ sheets: [{
    name: 'E.1 清单', matrix: standardBoqMatrix, merges: standardBoqMerges, hidden: false,
  }] }, { schema: getImportSchema('project_boq') });
  assert.equal(standardBoqRegions.length, 1);
  assert.equal(standardBoqRegions[0].headerStart <= 3, true);
  assert.equal(standardBoqRegions[0].headerEnd, 4);
  assert.equal(standardBoqRegions[0].columns[1].displayName, '项目编码');
  assert.equal(standardBoqRegions[0].rows.length, 2);
  assert.equal(standardBoqRegions[0].skippedRows.filter(row => row.kind === 'section').length, 2);
  assert.equal(standardBoqRegions[0].skippedRows.filter(row => row.kind === 'subtotal').length, 1);
  const standardBoqMapping = buildImportColumnMapping(standardBoqRegions[0].columns, standardBoqRegions[0].rows, 'project_boq');
  assert.equal(Boolean(standardBoqMapping.mapping.feature), true);

  const raggedRegions = detectImportRegions({ sheets: [{
    name: '拆行清单', hidden: false, merges: [], matrix: [
      ['序号', '项目名称', '项目特征', '单位', '工程量', '综合单价'],
      [1, '池壁混凝土', 'C30', 'm3', '', ''],
      ['', '', '1、抗渗等级 P8', '', '', ''],
      ['', '', '', '', 12.5, 680],
    ],
  }] }, { schema: getImportSchema('project_boq') });
  assert.equal(raggedRegions.length, 1);
  assert.equal(raggedRegions[0].rows.length, 1, '拆开的特征和计价字段应合并为一条逻辑明细');
  assert.equal(raggedRegions[0].rows[0].values[raggedRegions[0].columns[2].id].includes('抗渗等级 P8'), true);
  assert.equal(raggedRegions[0].rows[0].values[raggedRegions[0].columns[4].id], 12.5);
  assert.deepEqual(raggedRegions[0].rows[0].continuationRows, [3, 4]);
}

function testUnifiedImportSchemaAndHierarchicalMapping() {
  const columns = [
    { id: 'c1', columnIndex: 0, path: ['项目信息', '项目名称'], leaf: '项目名称', displayName: '项目信息 / 项目名称' },
    { id: 'c2', columnIndex: 1, path: ['清单费用', '综合单价'], leaf: '综合单价', displayName: '清单费用 / 综合单价' },
    { id: 'c3', columnIndex: 2, path: ['费用组成', '材料费', '单价'], leaf: '单价', displayName: '费用组成 / 材料费 / 单价' },
    { id: 'c4', columnIndex: 3, path: ['项目信息', '单位'], leaf: '单位', displayName: '项目信息 / 单位' },
    { id: 'c5', columnIndex: 4, path: ['数量', '工程量'], leaf: '工程量', displayName: '数量 / 工程量' },
  ];
  const rows = [{ values: { c1: '池壁混凝土', c2: '680', c3: '520', c4: 'm3', c5: '12.5' } }];
  const result = buildImportColumnMapping(columns, rows, 'project_boq');
  assert.equal(result.mapping.name, 'c1');
  assert.equal(result.mapping.unitPrice, 'c2');
  assert.equal(result.mapping.unitPrice === 'c3', false);
  assert.equal(result.mapping.unit, 'c4');
  assert.equal(result.mapping.qty, 'c5');
  assert.equal(getImportSchema('equipment').fields.some(field => field.key === 'specModel'), true);
  assert.equal(normalizeImportNumber('￥1,280.50'), 1280.5);
  assert.equal(normalizeImportNumber('（125.00）'), -125);
  assert.equal(normalizeImportNumber('5%'), 0.05);
  assert.equal(normalizeImportDate('2026年7月20日'), '2026-07-20');
}

function testUnifiedImportAnalysis() {
  const region = {
    id: 'sheet:1', signature: 'sig', sheetName: '清单', skippedRows: [],
    columns: [
      { id: 'name', columnIndex: 0, path: ['项目名称'], leaf: '项目名称', displayName: '项目名称' },
      { id: 'unit', columnIndex: 1, path: ['单位'], leaf: '单位', displayName: '单位' },
      { id: 'qty', columnIndex: 2, path: ['工程量'], leaf: '工程量', displayName: '工程量' },
      { id: 'price', columnIndex: 3, path: ['综合单价'], leaf: '综合单价', displayName: '综合单价' },
    ],
    rows: [
      { sourceRow: 4, sourceRowNumber: 5, kind: 'detail', values: { name: '池壁混凝土', unit: 'm3', qty: '12.5', price: '￥680' } },
      { sourceRow: 5, sourceRowNumber: 6, kind: 'detail', values: { name: '无工程量项', unit: '项', qty: '', price: '' } },
    ],
  };
  const preview = analyzeImport([region], { targetType: 'project_boq' });
  assert.equal(preview.counts.valid, 1);
  assert.equal(preview.counts.invalid, 1);
  assert.equal(preview.rows[0].data.amount, 8500);
  assert.equal(preview.rows[0].sourceRowNumber, 5);

  const contextRegion = {
    id: 'sheet:context', signature: 'context', sheetName: '上下文',
    columns: [
      { id: 'process', columnIndex: 0, path: ['专业'], leaf: '专业', displayName: '专业' },
      { id: 'name', columnIndex: 1, path: ['项目名称'], leaf: '项目名称', displayName: '项目名称' },
      { id: 'unit', columnIndex: 2, path: ['单位'], leaf: '单位', displayName: '单位' },
      { id: 'qty', columnIndex: 3, path: ['工程量'], leaf: '工程量', displayName: '工程量' },
    ],
    rows: [
      { sourceRow: 2, sourceRowNumber: 3, kind: 'detail', values: { process: '土建专业', name: '池壁', unit: 'm3', qty: 1 } },
      { sourceRow: 3, sourceRowNumber: 4, kind: 'detail', values: { process: '', name: '池底', unit: 'm3', qty: 2 } },
    ],
    skippedRows: [],
  };
  const inherited = analyzeImport([contextRegion], { targetType: 'project_boq', mappings: { context: { process: 'process', name: 'name', unit: 'unit', qty: 'qty' } } });
  assert.equal(inherited.rows[1].data.process, '土建专业');
  assert.equal(inherited.rows[1].data.name, '池底');

  const hierarchyColumns = [
    { id: 'code', columnIndex: 0, path: ['项目编码'], leaf: '项目编码', displayName: '项目编码' },
    { id: 'name', columnIndex: 1, path: ['项目名称'], leaf: '项目名称', displayName: '项目名称' },
    { id: 'unit', columnIndex: 2, path: ['计量单位'], leaf: '计量单位', displayName: '计量单位' },
    { id: 'qty', columnIndex: 3, path: ['工程量'], leaf: '工程量', displayName: '工程量' },
    { id: 'labor', columnIndex: 4, path: ['金额', '其中', '定额人工费'], leaf: '定额人工费', displayName: '金额 / 其中 / 定额人工费' },
  ];
  assert.equal(classifyImportRow(['0101', '土石方工程', '', '', ''], hierarchyColumns), 'section');
  assert.equal(classifyImportRow(['', '分部小计', '', '', ''], hierarchyColumns), 'subtotal');
  const hierarchyRegion = {
    id: 'sheet:hierarchy', signature: 'hierarchy', sheetName: '土建清单', title: 'E.1 分部分项工程量清单计价表',
    dataStart: 3, matrix: [['E.1 分部分项工程量清单计价表'], ['工程名称：土建工程'], []], columns: hierarchyColumns,
    rows: [{ sourceRow: 4, sourceRowNumber: 5, kind: 'detail', raw: ['010101001001', '平整场地', 'm2', '2700', '120'], values: { code: '010101001001', name: '平整场地', unit: 'm2', qty: '2700', labor: '120' } }],
    skippedRows: [
      { sourceRow: 3, sourceRowNumber: 4, kind: 'section', raw: ['0101', '土石方工程'], values: { code: '0101', name: '土石方工程' } },
      { sourceRow: 5, sourceRowNumber: 6, kind: 'subtotal', raw: ['', '分部小计'], values: { name: '分部小计' } },
    ],
  };
  const hierarchy = analyzeImport([hierarchyRegion], { targetType: 'project_boq', mappings: { hierarchy: { code: 'code', name: 'name', unit: 'unit', qty: 'qty', laborAmount: 'labor' } } });
  assert.equal(hierarchy.hierarchyRows.length, 2);
  assert.equal(hierarchy.rows[0].data.sourceUnitName, '土建工程');
  assert.equal(hierarchy.rows[0].data.sourceSectionCode, '0101');
  assert.equal(hierarchy.rows[0].data.sourceSectionName, '土石方工程');
  assert.equal(hierarchy.rows[0].data.laborAmount, 120);
  assert.deepEqual(hierarchy.rows[0].data.sourceSectionPath, ['土建工程', '土石方工程']);

  const otherChargeRegion = {
    id: 'sheet:other', signature: 'other', sheetName: 'H.1 其他项目清单与计价汇总表',
    title: '4 H.1 其他项目清单与计价汇总表', dataStart: 2,
    matrix: [['4 H.1 其他项目清单与计价汇总表'], ['工程名称：土建工程']],
    columns: [
      { id: 'seq', columnIndex: 0, path: ['序号'], leaf: '序号', displayName: '序号' },
      { id: 'name', columnIndex: 1, path: ['项目名称'], leaf: '项目名称', displayName: '项目名称' },
      { id: 'amount', columnIndex: 2, path: ['金额(元)'], leaf: '金额(元)', displayName: '金额(元)' },
    ],
    rows: [{ sourceRow: 2, sourceRowNumber: 3, kind: 'detail', raw: [1, '暂列金额', 500000], values: { seq: 1, name: '暂列金额', amount: 500000 } }],
    skippedRows: [],
  };
  assert.equal(detectProjectBoqRegionKind(otherChargeRegion, 'project_boq'), 'other_charge_summary');
  assert.equal(isImportFieldRequired({ key: 'unit', required: true }, 'project_boq', otherChargeRegion), false);
  assert.equal(isImportFieldRequired({ key: 'amount', required: false }, 'project_boq', otherChargeRegion), true);
  const otherCharge = analyzeImport([otherChargeRegion], { targetType: 'project_boq', mappings: { other: { code: 'seq', name: 'name', amount: 'amount' } } });
  assert.equal(otherCharge.counts.valid, 1);
  assert.equal(otherCharge.rows[0].data.lineType, 'other_charge');
  assert.equal(otherCharge.rows[0].data.chargeType, 'provisional_sum');
  assert.equal(otherCharge.rows[0].data.unit, '项');
  assert.equal(otherCharge.rows[0].data.qty, 1);
  assert.equal(otherCharge.rows[0].data.unitPrice, 500000);
  assert.equal(otherCharge.rows[0].data.amount, 500000);
  assert.equal(otherCharge.rows[0].issues.length, 0);
  const missingOtherCharge = analyzeImport([{ ...otherChargeRegion, rows: [{ ...otherChargeRegion.rows[0], values: { seq: 1, name: '暂列金额', amount: '' } }] }], { targetType: 'project_boq', mappings: { other: { code: 'seq', name: 'name', amount: 'amount' } } });
  assert.equal(missingOtherCharge.counts.invalid, 1);
  assert.equal(missingOtherCharge.rows[0].issues.some(issue => issue.code === 'missing_amount'), true);

  const duplicateQuotaRegion = {
    id: 'sheet:quota', signature: 'quota', sheetName: '定额', title: '定额库', dataStart: 1, matrix: [],
    columns: [
      { id: 'specialty', columnIndex: 0, path: ['专业'], leaf: '专业', displayName: '专业' },
      { id: 'name', columnIndex: 1, path: ['清单名称'], leaf: '清单名称', displayName: '清单名称' },
      { id: 'feature', columnIndex: 2, path: ['项目特征'], leaf: '项目特征', displayName: '项目特征' },
    ],
    rows: [
      { sourceRow: 1, sourceRowNumber: 2, kind: 'detail', raw: [], values: { specialty: '装饰装修', name: '油漆施工', feature: '两遍' } },
      { sourceRow: 2, sourceRowNumber: 3, kind: 'detail', raw: [], values: { specialty: '装饰装修', name: '油漆施工', feature: '两遍' } },
    ], skippedRows: [],
  };
  const duplicateQuota = analyzeImport([duplicateQuotaRegion], { targetType: 'quota', mappings: { quota: { specialty: 'specialty', name: 'name', feature: 'feature' } } });
  assert.equal(duplicateQuota.counts.valid, 1);
  assert.equal(duplicateQuota.counts.duplicates, 1);
  assert.equal(duplicateQuota.rows[1].issues.some(issue => issue.code === 'duplicate_in_file'), true);
  assert.deepEqual(summarizeImportSheets(duplicateQuota), [{ sheetName: '定额', regions: 1, total: 2, valid: 1, invalid: 1, duplicates: 1 }]);
  assert.equal(summarizeImportSheets({ ...duplicateQuota, regions: [...duplicateQuota.regions, { ...duplicateQuota.regions[0], id: 'sheet:quota:second' }] })[0].regions, 2);

  const reportRows = mergeCommitRows([
    { id: 'r1', importable: true, sheetName: '材料', sourceRowNumber: 2, issues: [] },
    { id: 'r2', importable: false, sheetName: '材料', sourceRowNumber: 3, issues: [{ severity: 'error', message: '缺少名称' }] },
    { id: 'r3', importable: true, sheetName: '材料', sourceRowNumber: 4, issues: [] },
  ], { rows: [
    { index: 0, status: 'created', priceStatus: 'created', errors: [] },
    { index: 1, status: 'error', priceStatus: 'none', errors: ['身份冲突'] },
  ] }, 'material');
  assert.deepEqual(reportRows.map(row => row.status), ['created', 'invalid', 'error']);
  assert.equal(reportRows[2].issues[0].message, '身份冲突');
}

async function testPhysicalWorkbookParsing() {
  if (!globalThis.XLSX) {
    const context = { ArrayBuffer, Uint8Array, DataView, TextEncoder, TextDecoder };
    vm.createContext(context);
    vm.runInContext(readFileSync(new URL('../assets/vendor/xlsx/xlsx.full.min.js', import.meta.url), 'utf8'), context);
    globalThis.XLSX = context.XLSX;
  }
  assert.equal(globalThis.XLSX.version, '0.20.3');
  await assert.rejects(() => parseImportFile(new File([new Uint8Array(11)], 'oversized.csv'), { maxFileSizeBytes: 10 }), /文件超过/);
  for (const [extension, bookType] of [['xlsx', 'xlsx'], ['xls', 'biff8']]) {
    const workbook = XLSX.utils.book_new();
    const visible = XLSX.utils.aoa_to_sheet([
      ['工程量清单', '', '', ''],
      ['项目信息', '', '费用', ''],
      ['项目名称', '单位', '工程量', '综合单价'],
      ['池壁混凝土', 'm3', 12.5, 680],
    ]);
    visible['!merges'] = [{ s: { r: 0, c: 0 }, e: { r: 0, c: 3 } }, { s: { r: 1, c: 0 }, e: { r: 1, c: 1 } }, { s: { r: 1, c: 2 }, e: { r: 1, c: 3 } }];
    XLSX.utils.book_append_sheet(workbook, visible, '清单');
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([['项目名称', '单位'], ['隐藏项', '项']]), '隐藏表');
    workbook.Workbook = { Sheets: [{ Hidden: 0 }, { Hidden: 1 }] };
    const written = XLSX.write(workbook, { type: 'array', bookType });
    const bytes = new Uint8Array(written.byteLength);
    bytes.set(new Uint8Array(written));
    const parsed = await parseImportFile(new File([bytes], `sample.${extension}`));
    assert.equal(parsed.fileType, extension);
    assert.equal(parsed.sheets.length, 2);
    assert.equal(parsed.sheets[0].merges.length, 3);
    assert.equal(parsed.sheets[1].hidden, true);
  }
  const offsetBook = XLSX.utils.book_new();
  const offsetSheet = XLSX.utils.aoa_to_sheet([]);
  XLSX.utils.sheet_add_aoa(offsetSheet, [
    ['基本信息', '', '计价', ''],
    ['项目名称', '单位', '工程量', '综合单价'],
    ['水泵安装', '台', 2, 30],
    ['风机安装', '台', 4, 50],
  ], { origin: 'D5' });
  offsetSheet['!ref'] = 'D5:G8';
  offsetSheet['!merges'] = [XLSX.utils.decode_range('D5:E5'), XLSX.utils.decode_range('F5:G5')];
  XLSX.utils.book_append_sheet(offsetBook, offsetSheet, '偏移表头');
  const offsetBytes = new Uint8Array(XLSX.write(offsetBook, { type: 'array', bookType: 'biff8' }));
  const offsetFile = await parseImportFile(new File([offsetBytes], 'offset.xls'));
  const offsetRegion = detectImportRegions(offsetFile)[0];
  assert.deepEqual(offsetRegion.rows.map(row => row.sourceRowNumber), [7, 8]);
  assert.equal(offsetRegion.columns[1].displayName, '基本信息 / 单位');

  const csvBytes = new TextEncoder().encode('\ufeff项目名称;单位;工程量;综合单价\n池壁混凝土;m3;12.5;680');
  const decoded = decodeCsvBuffer(csvBytes.buffer);
  assert.equal(decoded.encoding, 'utf-8');
  assert.equal(decoded.delimiter, ';');
  const csv = await parseImportFile(new File([csvBytes], 'sample.csv'));
  assert.equal(csv.csv.delimiter, ';');
  assert.equal(csv.sheets[0].matrix[1][0], '池壁混凝土');
}

async function testImportTemplateRoundTrip() {
  const templates = [
    ['project_boq', '工程量清单导入模板.xlsx', 1],
    ['boq_library', '清单库模板.xlsx', 1],
    ['boq_quota_bundle', '清单及定额组合导入模板.xlsx', 2],
    ['quota', '定额库模板.xlsx', 1],
    ['material', '材料库导入模板.xlsx', 1],
    ['equipment', '设备库导入模板.xlsx', 1],
  ];
  const originalWriteFile = XLSX.writeFile;
  let exported;
  XLSX.writeFile = (workbook, name) => { exported = { workbook, name }; };
  try {
    for (const [targetType, fileName, validRows] of templates) {
      await exportImportTemplate(targetType);
      assert.equal(exported.name, fileName);
      const bytes = new Uint8Array(XLSX.write(exported.workbook, { type: 'array', bookType: 'xlsx' }));
      const parsed = await parseImportFile(new File([bytes], fileName));
      const regions = detectImportRegions(parsed, { schema: getImportSchema(targetType) });
      const preview = analyzeImport(regions, { targetType });
      assert.equal(preview.counts.valid, validRows, fileName);
      assert.equal(preview.counts.invalid, 0, fileName);
      if (targetType === 'boq_quota_bundle') assert.deepEqual(preview.rows.map(row => row.data.rowKind), ['boq', 'quota']);
    }
  } finally {
    XLSX.writeFile = originalWriteFile;
  }
}

function testHierarchicalAiRecognitionValidation() {
  const request = createHierarchicalRecognitionRequest({
    targetType: 'project_boq', signature: 'sig',
    columns: [{ id: 'c1', path: ['项目信息', '项目名称'], leaf: '项目名称', unitHint: '' }, { id: 'c2', path: ['费用', '综合单价'], leaf: '综合单价', unitHint: '元/m3' }],
    rows: [{ values: { c1: '池壁混凝土', c2: 680 } }],
  });
  assert.equal(request.columns[0].samples[0], '池壁混凝土');
  const result = validateColumnRecognitionPayload({ suggestions: [{ fieldKey: 'name', columnId: 'c1', confidence: 'high', reason: '完整路径匹配' }], semanticSuggestions: [{ fieldKey: 'unitPrice', sampleValue: '实际采购', suggestedMeaning: '历史采购价', confidence: 'high', reason: '采购业务语义' }] }, request, { mapping: {} });
  assert.equal(result.mapping.name, 'c1');
  assert.equal(result.semanticSuggestions[0].suggestedMeaning, '历史采购价');
  assert.throws(() => validateColumnRecognitionPayload({ suggestions: [{ fieldKey: 'unknown', columnId: 'c1' }] }, request), /不支持的字段/);
  assert.throws(() => validateColumnRecognitionPayload({ suggestions: [{ fieldKey: 'name', columnId: 'c1' }, { fieldKey: 'feature', columnId: 'c1' }] }, request), /重复列映射/);

  const regionRequest = createRegionRecognitionRequest({ targetType: 'quota', region: {
    sheetName: '定额明细', title: '装饰装修定额', headerStart: 1, headerEnd: 2, confidence: 'medium',
    columns: [{ id: 'name', path: ['清单名称'], leaf: '清单名称' }], rows: [{ values: { name: '油漆施工' }, raw: ['错误样本'] }], skippedRows: [],
  } });
  assert.equal(regionRequest.sampleRows[0][0], '油漆施工');
  const regionResult = validateRegionRecognitionPayload({ kind: 'data', recommendation: 'include', confidence: 'high', reason: '包含定额明细', summary: '建议导入' }, regionRequest);
  assert.equal(regionResult.recommendation, 'include');
  assert.equal(regionResult.degraded, false);
  const qualityRequest = createImportQualityReviewRequest({ targetType: 'quota', counts: { total: 2, warnings: 1, duplicates: 1 }, rows: [{ sheetName: '定额', sourceRowNumber: 2, importable: false, issues: [{ code: 'duplicate_in_file', severity: 'error', message: '重复' }] }] });
  assert.equal(qualityRequest.issues[0].code, 'duplicate_in_file');
  const qualityResult = validateImportQualityReviewPayload({ summary: '需先处理重复', risks: [{ severity: 'high', title: '重复', detail: '存在重复身份', action: '保留唯一记录' }] }, qualityRequest);
  assert.equal(qualityResult.risks[0].severity, 'high');
}

function testCombinedNameFeatureColumnMetadata() {
  const source = '项目名称 项目特征';
  const meta = detectCombinedNameFeatureMeta([source, '计量单位'], [
    { [source]: '钢管内填芯\r\n1、混凝土灌芯长度：1.5m\r\n\r\n2、砼强度：C40', 计量单位: 'm3' },
    { [source]: '截桩\n1、桩类型：预应力混凝土空心方桩', 计量单位: '根' },
  ]);
  assert.deepEqual(meta, {
    source,
    strategy: 'first_line_name_rest_feature',
    status: 'ready',
    sampleCount: 2,
    validSampleCount: 2,
    preview: [
      { name: '钢管内填芯', feature: '1、混凝土灌芯长度：1.5m\n2、砼强度：C40' },
      { name: '截桩', feature: '1、桩类型：预应力混凝土空心方桩' },
    ],
  });
  assert.equal(detectCombinedNameFeatureMeta(['项目名称', '项目特征'], [{ 项目名称: '池壁', 项目特征: 'C30' }]), null);
  assert.equal(detectCombinedNameFeatureMeta([source], [{ [source]: '只有名称' }]).status, 'invalid');
}

function testAiImportRecognitionContract() {
  const request = createRecognitionRequest({
    targetType: 'project_boq',
    sheetName: '工程量清单',
    headers: ['编号', '项目内容', '单位', '数量'],
    sampleRows: Array.from({ length: 55 }, (_, index) => ({ 编号: index + 1, 项目内容: `条目${index + 1}`, 单位: 'm', 数量: index + 1 })),
  });
  assert.equal(request.sampleRows.length, 50);
  assert.deepEqual(Object.keys(request).sort(), ['availableFields', 'headers', 'sampleRows', 'sheetName', 'targetType']);
  assert.equal(request.availableFields.some(field => field.key === 'qty' && field.required), true);

  const valid = validateRecognitionPayload({
    summary: '识别到工程量清单',
    amountRule: 'calculated',
    fields: {
      name: { sourceType: 'column', source: '项目内容', confidence: 'high', reason: '名称列' },
      unit: { sourceType: 'column', source: '单位', confidence: 'high', reason: '单位列' },
      qty: { sourceType: 'column', source: '数量', confidence: 'high', reason: '数值列' },
    },
  }, { targetType: 'project_boq', sheetName: '工程量清单', sampleRows: [{ 项目内容: '池壁混凝土' }], headers: ['编号', '项目内容', '单位', '数量'] });
  assert.equal(valid.fields.name.source, '项目内容');
  assert.equal(valid.fields.name.confirmed, true);
  assert.equal(valid.fields.name.autoMatched, true);
  assert.equal(valid.fields.feature.sourceType, 'none');
  assert.equal(valid.fields.feature.confirmed, true);
  assert.equal(valid.analysis.sheetName, '工程量清单');
  assert.equal(valid.analysis.sampleRowCount, 1);
  assert.equal(valid.fields.feature.reason.includes('未匹配'), true);

  assert.throws(() => validateRecognitionPayload({
    fields: {
      name: { sourceType: 'column', source: '项目内容', confidence: 'high', reason: '' },
      unit: { sourceType: 'column', source: '单位', confidence: 'high', reason: '' },
      qty: { sourceType: 'column', source: '单位', confidence: 'high', reason: '' },
    },
  }, { targetType: 'project_boq', headers: ['项目内容', '单位'] }), /重复映射/);

  assert.throws(() => validateRecognitionPayload({
    fields: { name: { sourceType: 'column', source: '不存在列', confidence: 'high', reason: '' } },
  }, { targetType: 'boq_library', headers: ['清单名称', '单位'] }), /不存在/);

  const localFallback = validateRecognitionPayload({ fields: {} }, {
    targetType: 'boq_library',
    headers: ['专业', '清单编码', '清单名称', '项目特征', '单位', '工程数量'],
    sampleRows: [{ 专业: '水处理工程', 清单编码: '010101', 清单名称: '池壁混凝土', 项目特征: 'C40', 单位: 'm3', 工程数量: 18.5 }],
  });
  assert.equal(localFallback.fields.major.source, '专业');
  assert.equal(localFallback.fields.code.source, '清单编码');
  assert.equal(localFallback.fields.name.source, '清单名称');
  assert.equal(localFallback.fields.unit.source, '单位');
  assert.equal(localFallback.fields.defaultQty.source, '工程数量');
  assert.equal(localFallback.fields.name.confirmed, true);
  assert.equal(localFallback.fields.source.sourceType, 'none');
  assert.equal(localFallback.fields.source.confirmed, true);
}

function testAiImportWizardSafety() {
  assert.equal(normalizeWizardStep('confirm', { recognition: null, hasSheet: false }), 'upload');
  assert.equal(normalizeWizardStep('confirm', { recognition: null, hasSheet: true }), 'sheet');
  assert.equal(normalizeWizardStep('confirm', { recognition: { fields: {} }, hasSheet: true }), 'confirm');
  assert.deepEqual(
    splitImportedNameFeature('钢管内填芯\n1、混凝土灌芯长度：1.5m\n2、砼强度：C40', '钢管内填芯\n1、混凝土灌芯长度：1.5m\n2、砼强度：C40'),
    { name: '钢管内填芯', feature: '1、混凝土灌芯长度：1.5m\n2、砼强度：C40' },
  );
}

function testAiImportReadinessExplainsMissingRequiredMapping() {
  const fields = [
    { key: 'name', label: '清单名称', required: true },
    { key: 'unit', label: '单位', required: true },
  ];
  const reasons = getImportBlockingReasons(fields, {
    name: { sourceType: 'none', confirmed: true },
    unit: { sourceType: 'column', source: '计量单位', confirmed: true },
  }, { targetType: 'boq_library' });
  assert.deepEqual(reasons, ['“清单名称”是必填字段：请选择 Excel 来源列或填写固定值']);
  assert.deepEqual(getImportBlockingReasons(fields, {
    name: { sourceType: 'fixed', fixedValue: '', confirmed: true },
    unit: { sourceType: 'column', source: '计量单位', confirmed: true },
  }, { targetType: 'boq_library' }), ['“清单名称”填写了固定值，但内容为空']);

  assert.deepEqual(getImportBlockingReasons(fields, {
    name: { sourceType: 'column', source: '名称', confirmed: true },
    unit: { sourceType: 'none', confirmed: false },
  }, { targetType: 'boq_library' }), ['“单位”是必填字段：请选择 Excel 来源列或填写固定值']);
}

function testLibraryDetailSummary() {
  assert.deepEqual(getLibraryDetailSummary({
    code: '010501004001', name: '油池防水底板', unit: 'm3', defaultQty: 25,
    quotaItemIds: ['q-1', 'q-2'], source: '企业自建', version: 'V1.2', status: 'active',
    referenceCount: 3, lastReferencedProjectName: '油池改造工程', lastReferencedAt: '2026-07-13',
  }), {
    code: '010501004001', sourceLabel: '企业自建 · V1.2', statusLabel: '启用',
    qty: '25', quotaCount: 2, referenceLabel: '3 次', lastReference: '油池改造工程 · 2026-07-13',
  });
}

function testLibraryMetricCards() {
  assert.deepEqual(buildLibraryMetricCards({ total: 1268, water: 892, added: 48, references: 326 }), [
    { label: '清单总数', value: '1,268', unit: '个', note: '全部标准清单', icon: 'format_list_bulleted', tone: 'blue' },
    { label: '水处理工程清单', value: '892', unit: '个', note: '占比 70.3%', icon: 'water_drop', tone: 'teal' },
    { label: '本月新增清单', value: '48', unit: '个', note: '本月新增', icon: 'add', tone: 'blue' },
    { label: '被引用次数', value: '326', unit: '次', note: '累计引用', icon: 'trending_up', tone: 'amber' },
  ]);
}

function testIconSystem() {
  assert.equal(ICONS.navigation.boqLibrary, 'format_list_bulleted');
  assert.equal(ICONS.action.import, 'upload');
  assert.equal(ICONS.status.error, 'error');
  assert.equal(ICON_TONES.primary, 'teal');
  assert.equal(getIcon('action', 'remove'), 'delete');
  assert.equal(getIcon('missing', 'missing', 'info'), 'info');
}

function testWorkbookSummariesForAiImport() {
  const sheets = summarizeSheetMatrices([
    { name: '封面', matrix: [['污水厂项目'], ['编制单位：某设计院']] },
    { name: '不规范清单', matrix: [['序号', '工作内容描述', '计量', '工程量'], [1, '池壁混凝土', 'm3', 12]] },
  ]);
  assert.equal(sheets.length, 2);
  assert.equal(sheets[0].headers.length, 0);
  assert.equal(sheets[1].headers.includes('工作内容描述'), true);
  assert.equal(sheets[1].rows[0].工作内容描述, '池壁混凝土');
  assert.equal(sheets[1].previewRows.length, 1);
}

class MemoryDirectoryHandle {
  constructor(name) {
    this.name = name;
    this.kind = 'directory';
    this.directories = new Map();
    this.files = new Map();
  }

  async getDirectoryHandle(name, options = {}) {
    if (!this.directories.has(name)) {
      if (!options.create) throw notFound();
      this.directories.set(name, new MemoryDirectoryHandle(name));
    }
    return this.directories.get(name);
  }

  async getFileHandle(name, options = {}) {
    if (!this.files.has(name)) {
      if (!options.create) throw notFound();
      this.files.set(name, new MemoryFileHandle(name));
    }
    return this.files.get(name);
  }

  async queryPermission() { return 'granted'; }
  async requestPermission() { return 'granted'; }
}

class MemoryFileHandle {
  constructor(name) {
    this.name = name;
    this.kind = 'file';
    this.content = '';
  }

  async getFile() {
    return { text: async () => this.content };
  }

  async createWritable() {
    return {
      write: async value => { this.content = String(value); },
      close: async () => {},
    };
  }
}

function notFound() {
  const err = new Error('Not found');
  err.name = 'NotFoundError';
  return err;
}

testCosting();
testSpecialtyMatching();
testQuotaPagination();
testCostEstimationMath();
await testIndicatorAggregation();
testProjectCurrencies();
testBackupSafeAIConfig();
testAISystemPromptPresets();
testLegacyDefaultSystemPromptMigration();
testSystemPromptGenerationContract();
testExcelRows();
testQuotaExportRows();
testImportMapping();
testMappingTemplates();
testImportPricingRules();
testBoqLibraryItemIdentity();
testBoqLibraryEditPayload();
testSheetHeaderDetection();
testMergedHeaderTreeAndRegions();
testUnifiedImportSchemaAndHierarchicalMapping();
testUnifiedImportAnalysis();
testHierarchicalAiRecognitionValidation();
await testPhysicalWorkbookParsing();
await testImportTemplateRoundTrip();
testCombinedNameFeatureColumnMetadata();
testAiImportRecognitionContract();
testAiImportWizardSafety();
testImportCompletionHandoff();
testAiImportReadinessExplainsMissingRequiredMapping();
testLibraryDetailSummary();
testLibraryMetricCards();
testIconSystem();
testWorkbookSummariesForAiImport();
await testLocalFolderJsonStorage();
await testVersions();
await testQuoteWorkbookTrace();
await testArchiveEligibility();
await testDataEngine();
await testUnifiedImportReportCounts();
await testResourceImportPreflight();
await runImportWorkflowRegressions();
await testGlobalSearch();
await testAIAssistService();
await testExperienceService();
await testBoqLibraryService();
await testBuiltinDemoData();
await testCostEstimationPersistence();
await testCostWorkbookMatchesCurrentQuantity();
await testMaterialEquipmentDomain();
await testResourceWorkbench();
await testResourceAttachments();
await testBackupService();
await testQuotaBoqIntegration();
await testBoqQuotaRelations();
await testResourceHealth();
await testFinalFixes();
testAiCopilot();
await testAiSessionPersistence();
console.log('All tests passed');

async function testUnifiedImportReportCounts() {
  const memory = new Map();
  globalThis.localStorage = { getItem: () => null, setItem: () => {} };
  globalThis.window = { idbKeyval: { get: async key => memory.get(key), set: async (key, value) => memory.set(key, value) } };
  const { boqRepo, projectRepo } = await import('../assets/data/repository.js?v=6.15');
  await projectRepo.replaceAll([{ id: 'import-project', name: '导入统计测试项目', totalCost: 0 }]);

  const projectRegions = detectImportRegions({ sheets: [{ name: '清单', matrix: [
    ['清单编码', '项目名称', '单位', '工程量', '综合单价'],
    ['A01', '土方开挖', 'm³', 2, 30],
    ['A02', '混凝土', 'm³', 1, 0],
    ['A03', '钢筋', 't', 0, 5],
    ['', '合计', '', '', 60],
  ] }] });
  const projectPreview = analyzeImport(projectRegions);
  const projectReport = await commitImport(projectPreview, { projectId: 'import-project' });
  assert.deepEqual(projectReport.counts, {
    ...projectPreview.counts,
    attempted: 2, committed: 2, notWritten: 1, added: 2,
    updated: 0, duplicate: 0, pending: 1, conflict: 0,
  });
  assert.equal(projectReport.counts.skipped, 1);
  assert.equal(projectReport.counts.total, projectReport.counts.committed + projectReport.counts.notWritten);
  assert.equal(projectReport.outcome, 'success_with_warnings');
  assert.equal((await boqRepo.byProject('import-project')).length, 2);
  await projectRepo.update('import-project', { status: 'archived' });
  await assert.rejects(() => commitImport(projectPreview, { projectId: 'import-project', mode: 'replace' }), { code: 'PROJECT_ARCHIVED_READONLY' });
  assert.equal((await boqRepo.byProject('import-project')).length, 2);

  const materialRegions = detectImportRegions({ sheets: [{ name: '材料', matrix: [
    ['材料编码', '材料名称', '规格型号', '单位'],
    ['M01', '水泥', 'P.O 42.5', 't'],
    ['M01', '水泥', 'P.O 42.5', 't'],
    ['M02', '河砂', '细砂', ''],
  ] }] }, { schema: getImportSchema('material') });
  const materialPreview = analyzeImport(materialRegions, { targetType: 'material' });
  const materialReport = await commitImport(materialPreview);
  assert.deepEqual(materialReport.counts, {
    ...materialPreview.counts,
    attempted: 2, committed: 1, notWritten: 2, added: 1,
    updated: 0, duplicate: 1, pending: 0, conflict: 0,
  });
  assert.equal(materialReport.counts.total, materialReport.counts.committed + materialReport.counts.notWritten);
}

async function testResourceImportPreflight() {
  const memory = new Map();
  globalThis.localStorage = { getItem: () => null, setItem: () => {} };
  globalThis.window = { idbKeyval: { get: async key => memory.get(key), set: async (key, value) => memory.set(key, value) } };
  const { resourceRepo, resourcePriceRepo } = await import('../assets/data/repository.js?v=6.15');
  const existing = [
    { id: 'pump', resourceType: 'equipment', code: 'E01', name: '潜水泵', specModel: 'Q20', unit: '台' },
    { id: 'valve', resourceType: 'equipment', code: 'E02', name: '闸阀', specModel: 'DN80', unit: '台' },
    { id: 'steel', resourceType: 'material', code: 'M01', name: '槽钢', specModel: '10号', unit: 't' },
  ];
  await resourceRepo.replaceAll(existing);

  const workbook = XLSX.utils.book_new();
  const sheet = XLSX.utils.aoa_to_sheet([
    ['设备编码', '设备名称', '规格型号', '单位', '单价', '价格日期', '地区', '价格口径', '税率', '安装范围', '生效日期', '失效日期'],
    ['E01', '潜水泵', 'Q20', '台', '', '', '', '', ''],
    ['E01', '闸阀', 'DN80', '台', 90, '2026-07-01', '四川', '到场价', 13],
    ['M01', '风机', 'F01', '台', 120, '2026-07-01', '四川', '到场价', 13],
    ['E03', '过滤机', 'F20', '台', 0, '2026-07-01', '四川', '到场价', 13],
    ['E04', '加药装置', 'A20', '台', 250, '2026-07-01', '四川', '安装综合价', 13, '含调试', '2026-07-01', '2026-07-31'],
    ['E05', '鼓风机', 'F30', '台', 320, '2026-07-01', '四川', '安装综合价', 1.3],
    ['E06', '搅拌器', 'S20', '台', 180, '2026-07-01', '四川', '到场价', 0.13],
    ['E07', '气泵', 'Q15', '台', '—'],
    ['E08', '刮泥机', 'D20', '台', 420, '2026-07-01', '四川', '到场价', 13, '', '2026-07-20', '2026-07-15'],
  ]);
  sheet.I7.z = '0%';
  sheet.I8.z = '0%';
  XLSX.utils.book_append_sheet(workbook, sheet, '设备价格');
  const bytes = new Uint8Array(XLSX.write(workbook, { type: 'array', bookType: 'xlsx' }));
  const file = await parseImportFile(new File([bytes], '设备价格.xlsx'), { keepPercentFormat: true });
  const regions = detectImportRegions(file, { schema: getImportSchema('equipment') });
  const preview = await reviewResourceImport(analyzeImport(regions, { targetType: 'equipment' }));
  assert.equal(preview.counts.valid, 7);
  assert.equal(preview.counts.invalid, 2);
  assert.equal(preview.counts.pending, 3);
  assert.deepEqual(preview.rows.slice(0, 3).map(row => row.resourceAction), ['update', 'conflict', 'conflict']);
  assert.match(preview.rows[3].issues[0].message, /单价必须大于 0/);
  assert.match(preview.rows[5].issues.map(issue => issue.message).join(' '), /税率.*安装范围/);
  assert.equal(preview.rows[7].issues.length, 0);
  assert.match(preview.rows[8].issues[0].message, /失效日期不能早于生效日期/);
  assert.deepEqual(await resourceRepo.all(), existing);
  assert.deepEqual(await resourcePriceRepo.all(), []);

  // 提交前资料库可能已变化，重新检查会挡住新增的编码冲突。
  await resourceRepo.replaceAll([...existing, { id: 'other', resourceType: 'material', code: 'E08', name: '预先新增材料', unit: '件' }]);
  const report = await commitImport(preview);
  assert.equal(report.counts.committed, 6);
  assert.equal(report.counts.notWritten, 3);
  assert.equal(report.counts.conflict, 3);
  assert.equal(report.counts.pending, 2);
  assert.equal(report.rows[1].sourceRowNumber, 3);
  assert.equal(report.rows[5].priceStatus, 'pending');
  assert.equal(report.rows[5].issues.length, 2);
  assert.equal(report.rows[8].status, 'error');
  const prices = await resourcePriceRepo.all();
  assert.deepEqual(prices.map(price => price.taxRate), [13, 13]);
  assert.equal(prices[0].installationScope, '含调试');
  assert.equal(prices[0].validTo, '2026-07-31');
}

function testImportCompletionHandoff() {
  const result = normalizeHubImportResult({ projectId: 'project-1', success: '12', missingPrice: '3', total: '15', sourceName: '清单.xlsx' });
  assert.deepEqual(result, { projectId: 'project-1', success: 12, missingPrice: 3, total: 15, sourceName: '清单.xlsx' });
  assert.deepEqual(normalizeHubImportResult({ success: -1, missingPrice: 'bad' }), {
    projectId: '', success: 0, missingPrice: 0, total: 0, sourceName: '项目工程量清单',
  });
}

async function testLocalFolderJsonStorage() {
  globalThis.localStorage = {
    getItem: () => null,
    setItem: () => {},
  };
  globalThis.window = {
    idbKeyval: {
      get: async () => null,
      set: async () => {},
    },
  };
  const storage = await import('../assets/data/storage.js?v=test-folder-json');
  const root = new MemoryDirectoryHandle('污水造价数据库');
  await storage.writeStoresToDirectory(root, {
    projects: [{ id: 'p-local', name: '本地项目' }],
    project_boq: [{ id: 'b-local', projectId: 'p-local', name: '土方' }],
  }, { backupLabel: 'test' });

  const projects = await storage.readStoreFromDirectory(root, 'projects');
  assert.equal(projects.length, 1);
  assert.equal(projects[0].name, '本地项目');
  const storesDir = await root.getDirectoryHandle('stores');
  const projectsFile = await storesDir.getFileHandle('projects.json');
  const projectsPayload = JSON.parse(await (await projectsFile.getFile()).text());
  assert.equal(projectsPayload.store, 'projects');
  assert.equal(Array.isArray(projectsPayload.records), true);
  const manifestFile = await root.getFileHandle('manifest.json');
  const manifest = JSON.parse(await (await manifestFile.getFile()).text());
  assert.equal(manifest.storage, 'local-folder-json');
  assert.equal(manifest.stores.projects.file, 'stores/projects.json');
  const backupsDir = await root.getDirectoryHandle('backups');
  assert.equal([...backupsDir.files.keys()].some(name => name.startsWith('test-') && name.endsWith('.json')), true);
}

async function testQuoteWorkbookTrace() {
  const memory = new Map();
  const originalWriteFile = XLSX.writeFile;
  const previousWindow = globalThis.window;
  let exported;
  globalThis.window = { idbKeyval: { get: async key => memory.get(key), set: async (key, value) => memory.set(key, value) } };
  XLSX.writeFile = workbook => { exported = workbook; };
  try {
    const { projectRepo, boqRepo, projectBoqQuotaRelationRepo } = await import('../assets/data/repository.js?v=6.15');
    const { versionService } = await import('../assets/services/versionService.js?v=6.15');
    const project = { id: 'bid', name: '泵站投标', currency: 'USD', stage: '投标报价', priceYear: '2025' };
    await projectRepo.replaceAll([project, { id: 'usd', name: '美元接收项目', currency: 'USD' }, { id: 'cny', name: '人民币接收项目', currency: 'CNY' }]);
    await boqRepo.replaceAll([
      { id: 'a1', projectId: 'bid', code: '01', name: '设备', qty: 2, unit: '台', unitPrice: 50, amount: 90,
        sourceUnitName: '泵房', sourceSectionCode: 'A', sourceSectionName: '安装', sourceName: '泵站询价.xlsx',
        sourceSheetName: '设备', sourceRowNumbers: [4, 5], batchId: 'batch-a', amountRule: 'sourceAmount', sourceAmount: 90,
        costUnitPrice: 12345, costNote: '内部成本依据' },
      { id: 'b1', projectId: 'bid', code: '02', name: '基础', qty: 1, unit: '项', unitPrice: 60, amount: 60,
        sourceUnitName: '配电房', sourceSectionCode: 'A', sourceSectionName: '安装' },
      { id: 'a2', projectId: 'bid', code: '03', name: '支架', qty: 1, unit: '项', unitPrice: 50, amount: 50,
        sourceUnitName: '泵房', sourceSectionCode: 'A', sourceSectionName: '安装' },
      { id: 'n1', projectId: 'bid', code: '04', name: '报价折让后核定为零', qty: 1, unit: '项', unitPrice: 20, amount: 0,
        amountRule: 'sourceAmount', sourceAmount: 0 },
    ]);
    await projectBoqQuotaRelationRepo.replaceAll([{
      id: 'r1', projectId: 'bid', projectBoqLineId: 'a2', quotaItemId: 'quota-01',
      quotaSnapshot: { code: 'Q01', name: '成品支架', edition: '2025 版' },
    }]);
    const submitted = await versionService.createFromCurrent('bid', { name: '投标送审版' });
    await projectRepo.update('bid', { name: '泵站改造', stage: '结算参考', priceYear: '2026' });
    await boqRepo.update('a1', { amount: 110, sourceAmount: 110 });
    const revised = await versionService.createFromCurrent('bid', { name: '结算核对版' });
    const current = await projectRepo.findById('bid');
    for (const [version, expectedName, expectedTotal] of [
      [submitted, '泵站投标', 200], [revised, '泵站改造', 220],
    ]) {
      await exportBOQExcel(current, [], { version });
      const info = new Map(XLSX.utils.sheet_to_json(exported.Sheets['报价信息'], { header: 1 }));
      assert.equal(info.get('项目名称'), expectedName);
      assert.equal(info.get('版本编号'), version.id);
      assert.equal(info.get('报价币种'), 'USD');
      assert.equal(info.get('报价合计'), expectedTotal);
    }

    await exportBOQExcel(current, [], { version: submitted });
    const rows = XLSX.utils.sheet_to_json(exported.Sheets['工程量清单'], { header: 1 });
    assert.deepEqual(Array.from(rows.filter(row => row[2] === '分部小计'), row => row[7]), [140, 60]);
    const device = rows.find(row => row[2] === '设备');
    assert.deepEqual(Array.from(device).slice(7, 15), [90, 'USD', '泵房', '泵站询价.xlsx', '设备', '4、5', 'batch-a', '采用原表合价']);
    assert.match(rows.find(row => row[2] === '支架')[14], /Q01.*2025 版/);
    assert.equal(JSON.stringify(exported).includes('内部成本依据'), false);
    assert.equal(rows.flat().includes(12345), false);

    const bytes = new Uint8Array(XLSX.write(exported, { type: 'array', bookType: 'xlsx' }));
    const file = await parseImportFile(new File([bytes], '报价.xlsx'));
    const regions = detectImportRegions(file, { schema: getImportSchema('project_boq') });
    const preview = analyzeImport(regions);
    assert.equal(preview.amountRule, 'sourceAmount');
    assert.equal(preview.counts.valid, 4);
    assert.deepEqual(preview.rows.map(row => row.data.sourceCurrency), ['USD', 'USD', 'USD', 'USD']);
    assert.deepEqual(preview.rows.map(({ data }) => [data.sourceUnitName, data.sourceSectionCode, data.sourceSectionName, data.amount]), [
      ['泵房', 'A', '安装', 90], ['泵房', 'A', '安装', 50], ['配电房', 'A', '安装', 60], ['', '', '', 0],
    ]);
    assert.equal(preview.rows[3].data.sourceSectionRowNumber, null);
    const recalculated = analyzeImport(regions, { amountRule: 'calculated' });
    assert.deepEqual(recalculated.rows.map(({ data }) => data.amount), [100, 50, 60, 20]);
    const applied = await commitImport(preview, { projectId: 'usd' });
    assert.equal(applied.counts.committed, 4);
    assert.equal((await projectRepo.findById('usd')).totalCost, 200);
    const imported = await boqRepo.byProject('usd');
    assert.deepEqual(imported.map(line => [line.sourceUnitName, line.sourceSectionName, line.amount]),
      [['泵房', '安装', 90], ['泵房', '安装', 50], ['配电房', '安装', 60], ['', '', 0]]);
    const rejected = await commitImport(preview, { projectId: 'cny' });
    assert.equal(rejected.counts.committed, 0);
    assert.ok(rejected.rows.every(row => row.issues.some(issue => issue.code === 'boq_currency_mismatch')));

    const oldRows = rows.map(row => row.slice(0, 15));
    const oldInfo = XLSX.utils.sheet_to_json(exported.Sheets['报价信息'], { header: 1 }).filter(row => row[0] !== '报价文件格式');
    async function analyzeWorkbook(detailRows, infoRows) {
      const workbook = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(detailRows), '工程量清单');
      if (infoRows) XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(infoRows), '报价信息');
      const buffer = new Uint8Array(XLSX.write(workbook, { type: 'array', bookType: 'xlsx' }));
      const parsed = await parseImportFile(new File([buffer], '待导入.xlsx'));
      return analyzeImport(detectImportRegions(parsed, { schema: getImportSchema('project_boq') }));
    }
    const previousFormat = await analyzeWorkbook(oldRows, oldInfo);
    assert.deepEqual(previousFormat.rows.map(({ data }) => [data.sourceUnitName, data.sourceSectionName, data.amount]),
      [['泵房', '安装', 90], ['泵房', '安装', 50], ['配电房', '安装', 60], ['', '', 0]]);
    const unrelatedFile = await analyzeWorkbook([oldRows[3].slice(0, 8), device.slice(0, 8)]);
    assert.equal(unrelatedFile.amountRule, 'calculated');
    assert.equal(unrelatedFile.rows[0].data.amount, 100);

    await exportBOQExcel(current, await boqRepo.byProject('bid'));
    const draftInfo = new Map(XLSX.utils.sheet_to_json(exported.Sheets['报价信息'], { header: 1 }));
    assert.equal(draftInfo.get('报价版本'), '当前工作稿');
    assert.equal(draftInfo.get('报价合计'), 220);
  } finally {
    XLSX.writeFile = originalWriteFile;
    globalThis.window = previousWindow;
  }
}

async function testVersions() {
  const memory = new Map();
  globalThis.localStorage = {
    getItem: key => memory.has(`ls:${key}`) ? memory.get(`ls:${key}`) : null,
    setItem: (key, value) => memory.set(`ls:${key}`, value),
  };
  globalThis.window = {
    idbKeyval: {
      get: async key => memory.get(key),
      set: async (key, value) => memory.set(key, value),
    },
  };
  const repo = await import('../assets/data/repository.js?v=test-version');
  const { versionService } = await import('../assets/services/versionService.js?v=test-version');

  await repo.projectRepo.replaceAll([{ id: 'p1', name: '测试项目', totalCost: 100 }]);
  await repo.quotaRepo.replaceAll([
    { id: 'q1', name: '土方', feature: '综合', unit: 'm³', priceTotal: 10 },
    { id: 'q2', name: '钢筋', feature: 'HRB400', unit: 't', priceTotal: 3000 },
  ]);
  await repo.boqRepo.replaceAll([
    { id: 'l1', projectId: 'p1', quotaItemId: 'q1', name: '土方', unit: 'm³', qty: 10, factor: 1, unitPrice: 10, amount: 100, structureGroup: 'civil' },
  ]);

  const versionA = await versionService.createFromCurrent('p1', { name: 'A', note: '初版' });
  await repo.boqRepo.replaceAll([
    { id: 'l1', projectId: 'p1', quotaItemId: 'q1', name: '土方', unit: 'm³', qty: 12, factor: 1, unitPrice: 10, amount: 120 },
    { id: 'l2', projectId: 'p1', quotaItemId: 'q2', name: '钢筋', unit: 't', qty: 2, factor: 1, unitPrice: 3000, amount: 6000 },
  ]);
  const versionB = await versionService.createFromCurrent('p1', { name: 'B' });

  const savedA = await repo.versionRepo.findById(versionA.id);
  assert.equal(savedA.lines.length, 1);
  assert.equal(savedA.lines[0].qty, 10);

  const diff = await versionService.compare(versionA.id, versionB.id);
  assert.equal(diff.added.length, 1);
  assert.equal(diff.removed.length, 0);
  assert.equal(diff.modified.length, 1);
  assert.equal(diff.totalDelta, 6020);
  assert.equal(diff.categorySummary.some(row => row.id === 'civil'), true);

  const restored = await versionService.restore(versionA.id);
  const current = await repo.boqRepo.byProject('p1');
  const project = await repo.projectRepo.findById('p1');
  assert.equal(restored.restoredCount, 1);
  assert.equal(Boolean(restored.backup), true);
  assert.equal(current.length, 1);
  assert.equal(current[0].qty, 10);
  assert.notEqual(current[0].id, 'l1');
  assert.equal(project.totalCost, 100);

  const { boqService } = await import('../assets/services/boqService.js?v=test-version');
  const recommendations = await boqService.recommendQuota({ name: '钢筋', feature: 'HRB400', unit: 't' });
  assert.equal(recommendations[0].id, 'q2');
  await assert.rejects(() => boqService.replaceQuota(current[0].id, 'q2'), /单位无法直接换算/);
  await boqService.replaceQuota(current[0].id, 'q2', { quantityInQuotaUnit: 10 });
  const replaced = (await repo.boqRepo.byProject('p1'))[0];
  assert.equal(replaced.quotaItemId, 'q2');
  assert.equal(replaced.unitPrice, 3000);
  await boqService.updateStructureGroup(replaced.id, 'custom:安装清单');
  const grouped = (await repo.boqRepo.byProject('p1'))[0];
  assert.equal(grouped.structureGroup, 'custom:安装清单');
  await repo.projectBoqQuotaRelationRepo.replaceAll([{
    id: 'relation-original', projectId: 'p1', projectBoqLineId: grouped.id, quotaItemId: 'q2',
    quantityBasis: 'per_unit', quantityValue: 1, quotaSnapshot: { id: 'q2', name: '钢筋', unit: 't', priceTotal: 3000 },
  }]);
  const duplicate = await boqService.duplicateLine(grouped.id);
  assert.notEqual(duplicate.id, grouped.id);
  assert.equal(duplicate.copiedFromBoqLineId, grouped.id);
  assert.equal((await repo.boqRepo.byProject('p1')).length, 2);
  const duplicatedRelations = await repo.projectBoqQuotaRelationRepo.byBoqLine(duplicate.id);
  assert.equal(duplicatedRelations.length, 1);
  assert.notEqual(duplicatedRelations[0].id, 'relation-original');
  await repo.boqRepo.replaceAll([
    { id: 'risk1', projectId: 'p1', quotaItemId: '', name: '缺价项', unit: 'm²', qty: 0, factor: 1.3, unitPrice: 0, amount: 0 },
  ]);
  const audit = await boqService.audit('p1');
  assert.equal(audit.issues.missingPrice.length, 1);
  assert.equal(audit.issues.zeroQty.length, 1);
  assert.equal(audit.issues.factorRisk.length, 1);
  assert.equal(audit.issues.unmatchedQuota.length, 1);

  await repo.projectRepo.replaceAll([{ id: 'p-ref', name: '引用测试项目', totalCost: 100 }]);
  await repo.quotaRepo.replaceAll([{ id: 'q-ref', name: '被引用定额', unit: 'm³', priceTotal: 10 }]);
  await repo.boqRepo.replaceAll([{ id: 'line-ref', projectId: 'p-ref', quotaItemId: 'q-ref', name: '被引用清单', unit: 'm³', qty: 10, unitPrice: 10, factor: 1, amount: 100 }]);
  await repo.boqLibraryRepo.replaceAll([{ id: 'lib-ref', name: '引用清单库', unit: 'm³', quotaItemIds: ['q-ref'] }]);
  const { quotaService } = await import('../assets/services/quotaService.js?v=test-version');
  await assert.rejects(() => quotaService.remove('q-ref'), err => err.code === 'QUOTA_IN_USE' && err.usage.total === 2);
  const removal = await quotaService.remove('q-ref', { force: true });
  assert.equal(removal.projectLineCount, 1);
  assert.equal((await repo.boqRepo.byProject('p-ref')).find(line => line.id === 'line-ref').quotaReferenceStatus, 'missing');
  assert.deepEqual((await repo.boqLibraryRepo.findById('lib-ref')).quotaItemIds, []);
  const invalidAudit = await boqService.audit('p-ref');
  assert.equal(invalidAudit.issues.invalidQuotaReference.length, 1);
}

async function testDataEngine() {
  const memory = new Map();
  globalThis.localStorage = {
    getItem: key => memory.has(`de:${key}`) ? memory.get(`de:${key}`) : null,
    setItem: (key, value) => memory.set(`de:${key}`, value),
  };
  globalThis.window = {
    idbKeyval: {
      get: async key => memory.get(key),
      set: async (key, value) => memory.set(key, value),
    },
  };
  const repo = await import('../assets/data/repository.js?v=test-data-engine');
  const { dataEngineService } = await import('../assets/services/dataEngineService.js?v=test-data-engine');
  const { projectService } = await import('../assets/services/projectService.js?v=test-data-engine');

  await repo.dataFactRepo.replaceAll([]);
  await repo.dataCandidateRepo.replaceAll([]);
  await repo.dataJobRepo.replaceAll([]);
  await repo.dataQualityReportRepo.replaceAll([]);
  await repo.indicatorRepo.replaceAll([]);
  await repo.projectRepo.replaceAll([{ id: 'p2', name: '沉淀项目', type: '水厂', scale: '中型', structure: '钢筋砼', status: 'doing', totalCost: 100, currency: 'CNY', region: '江苏', priceYear: '2026', stage: '投标报价', taxIncluded: false, costScope: '建安工程费' }]);
  await repo.boqRepo.replaceAll([
    { id: 'l21', projectId: 'p2', quotaItemId: 'q1', code: '001', name: '土方', feature: '综合', unit: 'm³', qty: 10, factor: 1, unitPrice: 10, amount: 100 },
    { id: 'l22', projectId: 'p2', quotaItemId: '', code: '002', name: '缺价项', feature: '', unit: 'm²', qty: 0, factor: 1, unitPrice: 0, amount: 0 },
  ]);

  const ingest = await dataEngineService.ingestBOQ('p2', { sourceType: 'excel', sourceId: '清单.xlsx' });
  assert.equal(ingest.candidates.length, 2);
  assert.equal(ingest.report.missingPrice, 1);
  assert.equal(ingest.report.zeroQty, 1);
  assert.equal(ingest.report.unmatchedQuota, 1);
  assert.equal(ingest.report.qualityScore < 100, true);
  assert.equal(ingest.report.recommendations.some(t => t.includes('综合单价')), true);
  assert.equal(ingest.candidates.every(c => c.lineageId && c.datasetKey && c.schemaVersion === 1), true);
  assert.equal((await repo.dataCandidateRepo.all()).length, 2);
  assert.equal((await repo.dataFactRepo.all()).length, 0);
  const firstJob = (await repo.dataJobRepo.all()).find(j => j.type === 'ingest_boq');
  assert.equal(firstJob.stages.some(s => s.name === '质量检查' && s.status === 'done'), true);

  const promoted = await dataEngineService.promoteCandidates([ingest.candidates[0].id]);
  assert.equal(promoted.promoted, 1);
  assert.equal((await repo.dataFactRepo.all()).length, 1);
  assert.equal((await repo.dataCandidateRepo.all()).length, 1);

  const { versionService } = await import('../assets/services/versionService.js?v=test-data-engine');
  await repo.boqRepo.replaceAll([
    { id: 'l21', projectId: 'p2', quotaItemId: 'q1', code: '001', name: '土方', feature: '综合', unit: 'm³', qty: 10, factor: 1, unitPrice: 10, amount: 100 },
  ]);
  await versionService.createFromCurrent('p2', { name: '归档前版本' });
  await projectService.archive('p2');
  const facts = await repo.dataFactRepo.all();
  assert.equal(facts.some(f => f.factType === 'project_cost' && f.sourceType === 'archived_project'), true);
  assert.equal(facts.some(f => f.factType === 'category_cost' && f.sourceType === 'archived_project'), true);
  const indicators = await repo.indicatorRepo.all();
  assert.equal(indicators.some(i => i.metric === '总造价(元)'), true);
  const dashboard = await dataEngineService.dashboard();
  assert.equal(dashboard.qualityScore > 0, true);
  assert.equal(dashboard.sourceSummary.archived_project > 0, true);
  assert.equal(dashboard.stageSummary['采集'] > 0, true);
  await projectService.unlockForRevision('p2', '修订测试');
  assert.equal((await repo.dataFactRepo.all()).some(f => f.projectId === 'p2' && f.sourceType === 'archived_project'), false);
  assert.equal((await repo.indicatorRepo.all()).some(i => (i.sampleProjectIds || []).includes('p2')), false);

  await repo.projectRepo.replaceAll([
    ...(await repo.projectRepo.all()),
    { id: 'p3', name: '待回填项目', type: '水厂', scale: '小型', structure: '钢筋砼', status: 'archived', totalCost: 50 },
  ]);
  await repo.boqRepo.replaceAll([
    ...(await repo.boqRepo.all()),
    { id: 'l31', projectId: 'p3', quotaItemId: 'q3', code: '003', name: '模板', feature: '', unit: 'm²', qty: 5, factor: 1, unitPrice: 10, amount: 50 },
  ]);
  const beforePipeline = await dataEngineService.dashboard();
  assert.equal(beforePipeline.backfillNeeded, 1);
  const pipeline = await dataEngineService.runPipeline();
  assert.equal(pipeline.report.qualityScore > 0, true);
  const afterPipeline = await dataEngineService.dashboard();
  assert.equal(afterPipeline.backfillNeeded, 0);

  const backupShape = {
    data_facts: await repo.dataFactRepo.all(),
    data_candidates: await repo.dataCandidateRepo.all(),
    data_jobs: await repo.dataJobRepo.all(),
    data_quality_reports: await repo.dataQualityReportRepo.all(),
  };
  assert.equal(Array.isArray(backupShape.data_facts), true);
  assert.equal(Array.isArray(backupShape.data_quality_reports), true);
}

async function testArchiveEligibility() {
  const memory = new Map();
  globalThis.localStorage = {
    getItem: key => memory.has(`wf:${key}`) ? memory.get(`wf:${key}`) : null,
    setItem: (key, value) => memory.set(`wf:${key}`, value),
  };
  globalThis.window = {
    idbKeyval: {
      get: async key => memory.get(key),
      set: async (key, value) => memory.set(key, value),
    },
  };
  const repo = await import('../assets/data/repository.js?v=test-workflow');
  const { archiveEligibility } = await import('../assets/services/projectWorkflow.js?v=test-workflow');
  const { projectService, normalizeProjectMetadata } = await import('../assets/services/projectService.js?v=test-workflow');
  const { versionService } = await import('../assets/services/versionService.js?v=test-workflow');

  const project = { id: 'pa', name: '归档校验项目', status: 'doing', totalCost: 0 };
  assert.deepEqual(normalizeProjectMetadata({ code: ' P-01 ', client: ' 业主 ', region: ' 南京 ', stage: '投标报价', priceYear: 2026 }), {
    code: 'P-01', client: '业主', region: '南京', stage: '投标报价', priceYear: '2026', currency: 'CNY',
    pricingRegion: { province: '', city: '', district: '' }, pricingDate: '',
  });
  assert.equal(normalizeProjectMetadata({ priceYear: '20x6' }).priceYear, '');
  await repo.projectRepo.replaceAll([project]);
  await repo.boqRepo.replaceAll([
    { id: 'la1', projectId: 'pa', name: '缺价项', unit: 'm²', qty: 0, factor: 1, unitPrice: 0, amount: 0 },
  ]);
  await repo.versionRepo.replaceAll([]);
  let eligibility = archiveEligibility(project, await repo.boqRepo.byProject('pa'), []);
  assert.equal(eligibility.allowed, false);
  assert.equal(eligibility.blockers.some(b => b.id === 'missing_price'), true);
  assert.equal(eligibility.blockers.some(b => b.id === 'zero_qty'), true);
  assert.equal(eligibility.blockers.some(b => b.id === 'no_version'), true);
  await assert.rejects(() => projectService.archive('pa'), err => err.code === 'ARCHIVE_BLOCKED');

  await repo.boqRepo.replaceAll([
    { id: 'la1', projectId: 'pa', quotaItemId: 'q1', name: '合格项', unit: 'm²', qty: 10, factor: 1, unitPrice: 20, amount: 200 },
  ]);
  eligibility = archiveEligibility(project, await repo.boqRepo.byProject('pa'), []);
  assert.equal(eligibility.allowed, false);
  assert.equal(eligibility.blockers.some(b => b.id === 'no_version'), true);
  await versionService.createFromCurrent('pa', { name: '合格版本' });
  eligibility = archiveEligibility(project, await repo.boqRepo.byProject('pa'), await repo.versionRepo.byProject('pa'));
  assert.equal(eligibility.allowed, true);
}

async function testGlobalSearch() {
  const memory = new Map();
  globalThis.localStorage = {
    getItem: key => memory.has(`gs:${key}`) ? memory.get(`gs:${key}`) : null,
    setItem: (key, value) => memory.set(`gs:${key}`, value),
  };
  globalThis.window = {
    idbKeyval: {
      get: async key => memory.get(key),
      set: async (key, value) => memory.set(key, value),
    },
  };
  const repo = await import('../assets/data/repository.js?v=test-search');
  const { searchAll } = await import('../assets/services/globalSearchService.js?v=test-search');
  await repo.quotaRepo.replaceAll([{ id: 'q-search', name: '水池防水定额', feature: '池壁', category: '防水防腐', unit: 'm²', priceTotal: 118 }]);
  await repo.boqLibraryRepo.replaceAll([{ id: 'bl-search', code: 'BL-001', name: '水池防水清单', feature: '池壁防腐', unit: 'm²', status: 'active', quotaItemIds: ['q-search'] }]);
  await repo.projectRepo.replaceAll([{ id: 'p-search', name: '水池项目', type: '水厂', scale: '中型', process: 'AAO', structure: '钢筋砼', status: 'doing' }]);
  await repo.boqRepo.replaceAll([{ id: 'b-search', projectId: 'p-search', name: '水池防水', unit: 'm²', qty: 1, unitPrice: 0, amount: 0 }]);
  await repo.versionRepo.replaceAll([{ id: 'v-search', projectId: 'p-search', name: '水池版本', totalCost: 0, lines: [] }]);
  await repo.indicatorRepo.replaceAll([{ metric: '水池单水造价(元/(m³·d))', typeKey: '水厂 / 中型 / 钢筋砼', n: 2, confidence: '仅参考' }]);
  await repo.experienceCardRepo.replaceAll([{ id: 'e-search', title: '水池防水报价经验', lesson: '防水报价需核对基层条件', reviewStatus: 'confirmed', projectNameSnapshot: '水池项目' }]);
  const results = await searchAll('水池');
  const types = new Set(results.map(r => r.type));
  assert.equal(types.has('quota'), true);
  assert.equal(types.has('boq_library'), true);
  assert.equal(types.has('project'), true);
  assert.equal(types.has('indicator'), true);
  assert.equal(types.has('experience'), true);
  assert.equal(results.every(r => r.targetView && r.params), true);
}

async function testAIAssistService() {
  const memory = new Map();
  globalThis.localStorage = {
    getItem: key => memory.has(`ai:${key}`) ? memory.get(`ai:${key}`) : null,
    setItem: (key, value) => memory.set(`ai:${key}`, value),
  };
  globalThis.window = {
    idbKeyval: {
      get: async key => memory.get(key),
      set: async (key, value) => memory.set(key, value),
    },
  };
  const repo = await import('../assets/data/repository.js?v=test-ai-assist');
  const ai = await import('../assets/services/aiAssistService.js?v=test-ai-assist');
  await repo.quotaRepo.replaceAll([
    { id: 'q-ai-1', name: 'C30 钢筋混凝土池壁', feature: '混凝土强度等级：C30', category: '混凝土与钢筋', unit: 'm³', priceTotal: 780, tags: ['混凝土', '池壁'] },
    { id: 'q-ai-2', name: '池壁防水涂料', feature: '污水池内壁', category: '防水防腐', unit: 'm²', priceTotal: 118, tags: ['防水'] },
  ]);
  await repo.projectRepo.replaceAll([{ id: 'p-ai', name: '5 万吨/日 AAO 污水厂', type: '水厂', process: 'AAO' }]);
  await repo.boqRepo.replaceAll([
    { id: 'b-ai-1', projectId: 'p-ai', name: 'C30 钢筋混凝土池壁', feature: '', unit: '', qty: 10, factor: 1, unitPrice: 0, amount: 0 },
  ]);
  await repo.versionRepo.replaceAll([{ id: 'v-ai-1', projectId: 'p-ai', name: '上一版', totalCost: 100, lines: [] }]);
  await repo.indicatorRepo.replaceAll([{ metric: '总造价(元)', typeKey: '水厂', n: 1 }]);
  await repo.experienceCardRepo.replaceAll([{ id: 'e-ai', title: '防水经验', lesson: '防水需复核基层', reviewStatus: 'confirmed' }]);

  const line = (await repo.boqRepo.byProject('p-ai'))[0];
  const lineSuggestion = await ai.suggestBoqLine(line);
  assert.equal(lineSuggestion.suggestions.some(s => s.field === 'unit'), true);
  assert.equal(lineSuggestion.suggestions.some(s => s.field === 'unitPrice' && Number(s.suggestedValue) > 0), true);

  const draft = await ai.suggestBoqDraft({ name: '通用改造工程', type: '工业厂房' }, '包含钢筋混凝土和防水工程');
  assert.equal(draft.source, 'local');
  assert.equal(draft.suggestions.length > 0, true);
  assert.equal(draft.suggestions.every(item => item.quotaId && item.name), true);
  assert.equal(draft.suggestions.some(item => /混凝土|防水|钢筋/.test(item.name)), true);

  const missing = await ai.suggestMissingPrices([line]);
  assert.equal(missing.suggestions.length, 1);
  assert.equal(missing.suggestions[0].confidence, 'high');

  const mapping = await ai.suggestImportMapping(['项目名称', '工程量', '综合单价'], [{ 项目名称: '土方', 工程量: '10', 综合单价: '20' }]);
  assert.equal(mapping.suggestions.some(s => s.targetField === 'name' && s.sourceHeader === '项目名称'), true);
  assert.equal(mapping.suggestions.some(s => s.targetField === 'qty' && s.sourceHeader === '工程量'), true);

  const project = ai.suggestProjectInfo('某县污水厂二期 5 万吨/日 AAO 改扩建');
  assert.equal(project.suggestions.some(s => s.field === 'dailyCapacity' && s.suggestedValue === 5), true);
  assert.equal(project.suggestions.some(s => s.field === 'process' && s.suggestedValue === 'AAO'), true);

  const version = await ai.suggestVersionSummary('p-ai');
  assert.equal(version.suggestions.some(s => s.field === 'name'), true);
  assert.equal(version.suggestions.some(s => s.field === 'note'), true);

  const smart = await ai.smartSearch('找缺价最多的项目');
  assert.equal(smart.suggestions.some(s => s.targetView === 'boq' && s.params.priceStatus === 'missing'), true);

  const connection = await ai.testAIConnection();
  assert.equal(connection.confidence, 'low');

  const libraryItem = { name: 'C30 钢筋混凝土池壁', feature: '', unit: '', major: '', scope: '', structureGroup: '' };
  const localLibrary = await ai.suggestLibraryItem(libraryItem, await repo.quotaRepo.all());
  assert.equal(localLibrary.source, 'local');
  assert.equal(localLibrary.quotaSuggestions.length <= 5, true);
  assert.equal(localLibrary.quotaSuggestions[0].quotaId, 'q-ai-1');
  assert.equal(localLibrary.suggestions.some(s => s.field === 'feature' && s.apply === true), true);

  const protectedLibrary = await ai.suggestLibraryItem({ ...libraryItem, unit: '项', major: '人工确认专业' }, await repo.quotaRepo.all());
  assert.equal(protectedLibrary.suggestions.find(s => s.field === 'unit')?.apply, false);
  assert.equal(protectedLibrary.suggestions.find(s => s.field === 'major')?.apply, false);

  memory.set('ai:ai_config', JSON.stringify({ api_key: 'test-key', base_url: 'https://example.invalid/v1', model: 'test-model' }));
  globalThis.fetch = async () => { throw new Error('network unavailable'); };
  const fallbackLibrary = await ai.suggestLibraryItem(libraryItem, await repo.quotaRepo.all());
  assert.equal(fallbackLibrary.source, 'local');
  assert.equal(fallbackLibrary.warnings.some(w => w.includes('远端 AI')), true);

  // 远端建议可补充本地规则未覆盖的允许字段，且不得自动覆盖已有值。
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => ({ choices: [{ message: { content: JSON.stringify({
      fields: [{ field: 'scope', suggestedValue: '远端补充适用范围', confidence: 'high', reason: '远端语义判断' }],
      quotaIds: [],
    }) } }] }),
  });
  const remoteExtraField = await ai.suggestLibraryItem({ name: '未知工序', feature: '', unit: '', major: '', scope: '', structureGroup: '' }, await repo.quotaRepo.all());
  const scopeSuggestion = remoteExtraField.suggestions.find(s => s.field === 'scope');
  assert.equal(remoteExtraField.source, 'remote');
  assert.equal(scopeSuggestion?.suggestedValue, '远端补充适用范围');
  assert.equal(scopeSuggestion?.apply, true);

  // 无法解析或结构不合规的远端内容必须回退本地建议，并给出警告。
  for (const content of [
    '{not valid json',
    JSON.stringify({ fields: [{ field: 'feature', suggestedValue: '缺少 quotaIds' }] }),
    JSON.stringify({ fields: {}, quotaIds: [] }),
    JSON.stringify({ fields: [], quotaIds: 'q-ai-1' }),
  ]) {
    globalThis.fetch = async () => ({
      ok: true,
      json: async () => ({ choices: [{ message: { content } }] }),
    });
    const invalidRemoteFallback = await ai.suggestLibraryItem(libraryItem, await repo.quotaRepo.all());
    assert.equal(invalidRemoteFallback.source, 'local');
    assert.equal(invalidRemoteFallback.warnings.some(w => w.includes('远端 AI')), true);
  }
  globalThis.fetch = undefined;

  const applied = applyLibraryAISuggestions(libraryItem, ['q-ai-2'], {
    suggestions: [
      { field: 'feature', suggestedValue: 'AI 补全特征', apply: true },
      { field: 'unit', suggestedValue: 'm³', apply: false },
      { field: 'code', suggestedValue: '不可修改', apply: true },
    ],
    quotaSuggestions: [{ quotaId: 'q-ai-1', apply: true }, { quotaId: 'q-ai-2', apply: false }],
  });
  assert.equal(applied.fields.feature, 'AI 补全特征');
  assert.equal(applied.fields.unit, undefined);
  assert.equal(applied.fields.code, undefined);
  assert.deepEqual(applied.quotaItemIds, ['q-ai-2', 'q-ai-1']);
}

async function testExperienceService() {
  const memory = new Map();
  const originalFetch = globalThis.fetch;
  globalThis.localStorage = {
    getItem: key => memory.has(`ex:${key}`) ? memory.get(`ex:${key}`) : null,
    setItem: (key, value) => memory.set(`ex:${key}`, value),
  };
  globalThis.window = {
    idbKeyval: {
      get: async key => memory.get(key),
      set: async (key, value) => memory.set(key, value),
    },
  };
  const repo = await import('../assets/data/repository.js?v=test-experience');
  const { experienceService } = await import('../assets/services/experienceService.js?v=test-experience');
  await Promise.all([
    repo.projectRepo.replaceAll([{ id: 'p4', name: '经验项目', type: '水厂', scale: '中型', structure: '钢筋砼', process: 'AAO', status: 'doing', totalCost: 1500 }]),
    repo.boqRepo.replaceAll([
      { id: 'l41', projectId: 'p4', quotaItemId: 'q1', name: '防水卷材', feature: '池壁', unit: 'm²', qty: 10, factor: 1, unitPrice: 50, amount: 500 },
      { id: 'l42', projectId: 'p4', quotaItemId: '', name: '暂估设备', feature: '', unit: '台', qty: 1, factor: 1.3, unitPrice: 0, amount: 0 },
    ]),
    repo.versionRepo.replaceAll([{ id: 'v4', projectId: 'p4', name: '报审版', note: '提交前复盘', totalCost: 500, lineCount: 2, missingPriceCount: 1, lines: [] }]),
    repo.dataQualityReportRepo.replaceAll([{ id: 'r4', projectId: 'p4', qualityLevel: '需复核', qualityScore: 72, recommendations: ['补齐综合单价'], createdAt: '2026-01-01T00:00:00.000Z' }]),
    repo.experienceSessionRepo.replaceAll([]),
    repo.experienceCardRepo.replaceAll([]),
  ]);

  const session = await experienceService.startReview({ projectId: 'p4', versionId: 'v4', sourceType: 'version_saved' });
  assert.equal(session.projectId, 'p4');
  assert.equal(session.versionId, 'v4');
  assert.equal(session.questions.length >= 3, true);
  assert.equal(session.status, 'drafting');
  assert.equal(session.questionSource, 'local');
  assert.equal(typeof session.extraction.score, 'number');
  assert.equal(session.extraction.gaps.some(g => g.key === 'evidence'), true);

  globalThis.localStorage.setItem('ai_config', JSON.stringify({
    provider: 'test',
    base_url: 'https://example.test/v1',
    api_key: 'sk-test',
    model: 'test-model',
    system: 'test',
  }));
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => ({
      choices: [{
        message: {
          content: JSON.stringify({
            questions: [
              { id: 'ai_price_basis', label: '价格依据', prompt: 'AI：这次防水单价依据哪份询价或历史项目？' },
              { id: 'ai_risk_boundary', label: '风险边界', prompt: 'AI：暂估设备的价格边界如何向业主说明？' },
              { id: 'ai_reuse_condition', label: '复用条件', prompt: 'AI：哪些条件满足时这条经验才能复用？' },
            ],
          }),
        },
      }],
    }),
  });
  const aiSession = await experienceService.startReview({ projectId: 'p4', versionId: 'v4', sourceType: 'version_saved' });
  assert.equal(aiSession.questionSource, 'ai');
  assert.equal(aiSession.questions[0].id, 'ai_price_basis');
  assert.equal(aiSession.questions[0].prompt.includes('AI：'), true);
  globalThis.fetch = originalFetch;
  globalThis.localStorage.setItem('ai_config', JSON.stringify({}));
  const aiFallbackDraft = await experienceService.draftCard(aiSession.id, {
    ai_price_basis: '参考上一期 AAO 水厂池壁防水结算价，并补充本地询价。',
    ai_risk_boundary: '暂估设备必须注明品牌范围和二次询价机制。',
    ai_reuse_condition: '仅适用于池体结构和防水做法相近的中型水厂。',
  });
  assert.equal(aiFallbackDraft.lesson.includes('AAO 水厂池壁防水'), true);
  assert.equal(aiFallbackDraft.applicability.includes('中型水厂'), true);
  assert.equal(aiFallbackDraft.risks.includes('暂估设备'), true);
  assert.equal(typeof aiFallbackDraft.extractionScore, 'number');
  assert.equal(aiFallbackDraft.extraction.checks.some(item => item.key === 'boundary'), true);

  const refinedLocal = await experienceService.refineQuestions(session.id, {
    judgement: '防水按池壁做法计取。',
  });
  assert.equal(refinedLocal.followUpSource, 'local');
  assert.equal(refinedLocal.questions.some(q => q.level === 'L2'), true);
  assert.equal(refinedLocal.questions.some(q => q.id === 'followup_boundary'), true);
  assert.equal(refinedLocal.extraction.gaps.some(g => g.key === 'boundary'), true);

  globalThis.localStorage.setItem('ai_config', JSON.stringify({
    provider: 'test',
    base_url: 'https://example.test/v1',
    api_key: 'sk-test',
    model: 'test-model',
    system: 'test',
  }));
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => ({
      choices: [{
        message: {
          content: JSON.stringify({
            questions: [
              { id: 'ai_followup_evidence', label: '证据补充', prompt: 'AI：这条口径需要保留哪份询价或版本证据？' },
            ],
          }),
        },
      }],
    }),
  });
  const refinedAi = await experienceService.refineQuestions(aiSession.id, {
    ai_price_basis: '参考上一期 AAO 水厂池壁防水结算价。',
  });
  assert.equal(refinedAi.followUpSource, 'ai');
  assert.equal(refinedAi.questions.some(q => q.id === 'ai_followup_evidence' && q.level === 'L2'), true);
  globalThis.fetch = originalFetch;
  globalThis.localStorage.setItem('ai_config', JSON.stringify({}));

  const draft = await experienceService.draftCard(session.id, {
    judgement: '防水按池壁做法计取，暂估设备需二次询价。',
    reuse: 'AAO 水厂池体防水先按面积口径复核，再核对构造做法。',
    boundary: '若图纸构造层数变化，不直接复用。',
  });
  assert.equal(draft.title.includes('经验项目'), true);
  assert.equal(draft.category, '投标报价复盘');
  assert.equal(draft.status, undefined);
  assert.equal(draft.extractionScore >= 70, true);
  assert.equal(Array.isArray(draft.extractionGaps), true);

  const revisedTitle = 'AAO 水厂防水报价复盘';
  const revisedLesson = '池壁防水先核对施工界面，再按迎水面和背水面分别组价。';
  await experienceService.saveProgress(session.id, {
    draftPatch: { title: revisedTitle, lesson: '', risks: '' },
  });
  const pending = await repo.experienceSessionRepo.findById(session.id);
  assert.equal(pending.status, 'draft_ready');
  assert.equal(pending.draft.lesson, '');
  assert.equal((await repo.experienceCardRepo.all()).length, 0);
  await assert.rejects(experienceService.confirmCard(session.id), /请补充标题和经验结论/);
  const [, regenerated] = await Promise.all([
    experienceService.saveProgress(session.id, { draftPatch: { lesson: revisedLesson } }),
    experienceService.draftCard(session.id, { boundary: '仅适用于穿墙节点已确认的现浇池壁。' }),
  ]);
  assert.equal(regenerated.title, revisedTitle);
  assert.equal(regenerated.lesson, revisedLesson);
  assert.equal(regenerated.risks, '');
  assert.equal(regenerated.applicability, '仅适用于穿墙节点已确认的现浇池壁。');

  const [card, repeatedConfirmation] = await Promise.all([
    experienceService.confirmCard(session.id, {}, { nextRisk: '现场签证应保留止水带单列的确认单。' }),
    experienceService.confirmCard(session.id, { title: '重复提交' }),
  ]);
  assert.equal(repeatedConfirmation.id, card.id);
  assert.equal(repeatedConfirmation.title, 'AAO 水厂防水报价复盘');
  assert.equal(card.status, 'confirmed');
  assert.equal(card.reviewStatus, 'confirmed');
  assert.equal(card.knowledgeType, '经验卡');
  assert.equal(card.projectType, '水厂');
  assert.equal(card.processType, 'AAO');
  assert.equal(card.keywords.includes('防水'), true);
  assert.equal(Array.isArray(card.evidenceRefs), true);
  assert.equal(card.extractionScore >= 70, true);
  assert.equal(card.extraction.checks.some(item => item.key === 'evidence'), true);
  assert.equal(Array.isArray(card.extractionGaps), true);
  assert.equal(card.reuseCount, 0);
  assert.equal(card.projectId, 'p4');
  assert.equal(card.projectNameSnapshot, '经验项目');
  assert.equal((await repo.experienceCardRepo.all()).length, 1);
  const updatedSession = await repo.experienceSessionRepo.findById(session.id);
  assert.equal(updatedSession.status, 'confirmed');
  assert.equal(updatedSession.answers.nextRisk, '现场签证应保留止水带单列的确认单。');
  await assert.rejects(experienceService.saveProgress(session.id, { draftPatch: { lesson: '过期的编辑' } }), /复盘已入库/);

  const hits = await experienceService.searchCards('防水 经验', { type: '水厂', process: 'AAO' });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].id, card.id);
  const afterSearch = await repo.experienceCardRepo.findById(card.id);
  assert.equal(afterSearch.reuseCount, 1);
  assert.equal(Boolean(afterSearch.lastUsedAt), true);

  await repo.experienceCardRepo.upsert({
    id: 'legacy-card',
    title: '旧卡片',
    projectId: 'p4',
    projectNameSnapshot: '经验项目',
    tags: ['水厂', '防水'],
    lesson: '旧经验也应该进入知识库',
    applicability: '同类项目参考',
    risks: '需复核',
    expiresAt: '2020-01-01',
    status: 'confirmed',
  });
  const kbAll = await experienceService.listKnowledgeBase({ keyword: '防水' });
  assert.equal(kbAll.items.some(item => item.id === 'legacy-card' && item.reviewStatus === 'confirmed'), true);
  assert.equal(kbAll.items.some(item => item.id === card.id), true);
  assert.equal(kbAll.items.find(item => item.id === 'legacy-card').extractionScore > 0, true);
  const kbFiltered = await experienceService.listKnowledgeBase({ projectType: '水厂', processType: 'AAO', status: 'confirmed' });
  assert.equal(kbFiltered.items.some(item => item.id === card.id), true);
  const expired = await experienceService.listKnowledgeBase({ expired: 'expired' });
  assert.equal(expired.items.some(item => item.id === 'legacy-card'), true);

  const reused = await experienceService.recordReuse(card.id);
  assert.equal(reused.reuseCount, 2);
  const needsReview = await experienceService.markNeedsReview(card.id, '市场价变化后复核');
  assert.equal(needsReview.reviewStatus, 'needs_review');
  assert.equal(needsReview.reviewNote, '市场价变化后复核');
  const [revised, reusedAfterRevision] = await Promise.all([
    experienceService.updateCard(card.id, {
      title: '穿墙节点计价', lesson: '按最新核对的节点口径拆分池壁防水与套管价格。', applicability: '',
    }),
    experienceService.recordReuse(card.id),
  ]);
  assert.equal(revised.id, card.id);
  assert.equal(revised.sessionId, session.id);
  assert.equal(revised.versionId, card.versionId);
  assert.equal(revised.confirmedAt, card.confirmedAt);
  assert.equal(revised.reviewStatus, 'needs_review');
  assert.equal(revised.reviewNote, needsReview.reviewNote);
  assert.deepEqual(revised.evidenceRefs, card.evidenceRefs);
  assert.equal(revised.extraction.gaps.some(gap => gap.key === 'boundary'), true);
  assert.equal(reusedAfterRevision.reuseCount, 3);
  const revisionResults = await experienceService.listKnowledgeBase({ keyword: '穿墙节点计价' });
  assert.equal(revisionResults.items[0].id, card.id);
  assert.equal(revisionResults.items[0].lesson, revised.lesson);
  await assert.rejects(experienceService.updateCard(card.id, { lesson: ' ' }), /请补充标题和经验结论/);
  assert.equal((await repo.experienceCardRepo.findById(card.id)).lesson, revised.lesson);
  const archivedCard = await experienceService.archiveCard(card.id);
  assert.equal(archivedCard.reviewStatus, 'archived');
  const afterArchiveHits = await experienceService.searchCards('防水 经验', { type: '水厂', process: 'AAO' });
  assert.equal(afterArchiveHits.some(item => item.id === card.id), false);

  await repo.projectRepo.remove('p4');
  const afterProjectDelete = await repo.experienceCardRepo.all();
  assert.equal(afterProjectDelete.length, 2);
  assert.equal(afterProjectDelete.every(c => c.projectNameSnapshot === '经验项目'), true);
  globalThis.fetch = originalFetch;
}

async function testBoqLibraryService() {
  const memory = new Map();
  globalThis.localStorage = { getItem: () => null, setItem: () => {} };
  globalThis.window = { idbKeyval: { get: async key => memory.get(key), set: async (key, value) => memory.set(key, value) } };
  const repo = await import('../assets/data/repository.js?v=6.15');
  const { boqLibraryService } = await import('../assets/services/boqLibraryService.js');
  await repo.projectRepo.replaceAll([{ id: 'library-project', name: '清单库测试项目', totalCost: 0 }]);
  await repo.quotaRepo.replaceAll([{ id: 'library-quota', name: '池壁定额', unit: 'm³', priceTotal: 680, useBreakdown: false }]);
  await repo.boqRepo.replaceAll([]);
  await repo.boqLibraryRepo.replaceAll([]);
  const item = await boqLibraryService.save({ code: 'LIB-001', name: '钢筋混凝土池壁', feature: 'C30 P6', unit: 'm³', defaultQty: 12, quotaItemIds: ['library-quota'] });
  const line = await boqLibraryService.applyToProject(item.id, 'library-project');
  assert.equal(line.boqLibraryItemId, item.id);
  assert.equal(line.unitPrice, 680);
  assert.equal(line.amount, 8160);
  const saved = await repo.boqLibraryRepo.findById(item.id);
  assert.equal(saved.referenceCount, 1);
  assert.equal(saved.lastReferencedProjectName, '清单库测试项目');
  const projectLineSnapshot = {
    name: line.name,
    feature: line.feature,
    unit: line.unit,
    qty: line.qty,
    unitPrice: line.unitPrice,
  };
  const edited = await boqLibraryService.save({
    ...saved,
    name: '复核后的池壁',
    feature: 'C35 P8',
    unit: 'm²',
    defaultQty: 99,
    quotaItemIds: [],
  });
  assert.equal(edited.id, item.id);
  assert.equal(edited.createdAt, item.createdAt);
  assert.equal(edited.referenceCount, 1);
  assert.equal(edited.lastReferencedProjectName, '清单库测试项目');
  assert.deepEqual(edited.quotaItemIds, []);
  const projectLineAfterLibraryEdit = (await repo.boqRepo.byProject('library-project')).find(row => row.id === line.id);
  assert.deepEqual({
    name: projectLineAfterLibraryEdit.name,
    feature: projectLineAfterLibraryEdit.feature,
    unit: projectLineAfterLibraryEdit.unit,
    qty: projectLineAfterLibraryEdit.qty,
    unitPrice: projectLineAfterLibraryEdit.unitPrice,
  }, projectLineSnapshot);
  await assert.rejects(() => boqLibraryService.save({ code: 'LIB-001', name: '重复编码', unit: '项' }), /已存在相同清单/);
  await assert.rejects(() => boqLibraryService.save({ name: '复核后的池壁', feature: 'C35 P8', unit: 'm²' }), /已存在相同清单/);
  await repo.boqRepo.update(line.id, { qty: 20 });
  assert.equal((await repo.boqLibraryRepo.findById(item.id)).defaultQty, 99);

  const noPrice = await boqLibraryService.save({ code: 'LIB-002', name: '未匹配项', unit: '项', quotaItemIds: [] });
  const noPriceLine = await boqLibraryService.applyToProject(noPrice.id, 'library-project');
  assert.equal(noPriceLine.priceMissing, true);
  assert.equal(noPriceLine.quotaItemId, '');
}

async function testBuiltinDemoData() {
  const memory = new Map();
  if (!globalThis.crypto?.randomUUID) {
    Object.defineProperty(globalThis, 'crypto', {
      value: { randomUUID: () => `uuid-${Math.random().toString(36).slice(2)}` },
      configurable: true,
    });
  }
  globalThis.localStorage = {
    getItem: key => memory.has(`demo:${key}`) ? memory.get(`demo:${key}`) : null,
    setItem: (key, value) => memory.set(`demo:${key}`, value),
  };
  globalThis.window = {
    idbKeyval: {
      get: async key => memory.get(key),
      set: async (key, value) => memory.set(key, value),
    },
  };
  const repo = await import('../assets/data/repository.js?v=test-demo');
  const { ensureDemoData, removeDemoData } = await import('../assets/data/demo.js?v=test-demo');

  await Promise.all([
    repo.quotaRepo.replaceAll([]),
    repo.boqLibraryRepo.replaceAll([]),
    repo.projectRepo.replaceAll([]),
    repo.boqRepo.replaceAll([]),
    repo.versionRepo.replaceAll([]),
    repo.indicatorRepo.replaceAll([]),
    repo.dataFactRepo.replaceAll([]),
    repo.dataCandidateRepo.replaceAll([]),
    repo.dataJobRepo.replaceAll([]),
    repo.dataQualityReportRepo.replaceAll([]),
    repo.experienceSessionRepo.replaceAll([]),
    repo.experienceCardRepo.replaceAll([]),
    repo.resourceRepo.replaceAll([]),
    repo.resourcePriceRepo.replaceAll([]),
    repo.quotaResourceUsageRepo.replaceAll([]),
    repo.resourceAttachmentRepo.replaceAll([]),
  ]);

  const first = await ensureDemoData();
  assert.equal(first.loaded, true);
  assert.equal((await repo.projectRepo.all()).length, 3);
  assert.equal((await repo.quotaRepo.all()).length >= 10, true);
  assert.equal((await repo.boqLibraryRepo.all()).length >= 5, true);
  assert.equal((await repo.boqRepo.all()).length >= 20, true);
  assert.equal((await repo.versionRepo.all()).length >= 3, true);
  assert.equal((await repo.dataFactRepo.all()).some(f => f.sourceType === 'archived_project'), true);
  const demoResources = await repo.resourceRepo.all();
  assert.equal(demoResources.length >= 6, true);
  assert.equal(demoResources.every(item => item.demoSource === 'builtin'), true);
  assert.equal((await repo.resourcePriceRepo.all()).every(item => item.demoSource === 'builtin'), true);

  const second = await ensureDemoData();
  assert.equal(second.loaded, true);
  assert.equal((await repo.projectRepo.all()).length, 3);
  await repo.resourceRepo.upsert({ id: 'personal-resource', resourceType: 'material', code: 'PERSONAL-M-001', name: '个人材料', unit: 'm', status: 'active' });
  assert.equal((await ensureDemoData()).loaded, false, '个人资源存在时不得混合加载演示数据');
  const removed = await removeDemoData();
  assert.equal(removed.removedProjects, 3);
  assert.deepEqual((await repo.resourceRepo.all()).map(item => item.id), ['personal-resource']);
  assert.equal((await repo.resourcePriceRepo.all()).length, 0);
}
