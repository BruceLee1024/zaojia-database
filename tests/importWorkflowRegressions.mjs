import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { exportBoqLibraryExcel, exportImportTemplate, parseImportFile, QUOTA_EXPORT_HEADERS, quotaExportRows } from '../assets/data/excel.js?v=6.15';
import { BOQ_SNAPSHOT_SHEET } from '../assets/data/boqLibraryWorkbook.js?v=6.15';
import { buildHeaderTree, detectImportRegions } from '../assets/data/importEngine.js?v=6.15';
import { boqLibraryQuotaRelationRepo, boqLibraryRepo, boqRepo, projectRepo, quotaRepo, resourcePriceRepo, resourceRepo, quotaResourceUsageRepo } from '../assets/data/repository.js?v=6.15';
import { getImportSchema } from '../assets/services/importSchemaService.js?v=6.15';
import { analyzeImport, commitImport, planImport, recoverImportBatch, reviewResourceImport } from '../assets/services/importWorkflowService.js?v=6.15';

import { dataCandidateRepo, dataFactRepo, dataQualityReportRepo, dataJobRepo, indicatorRepo, projectLifecycleEventRepo, projectBoqQuotaRelationRepo, versionRepo, dbGetAll, dbSetAll } from '../assets/data/repository.js?v=6.15';
import { dataEngineService } from '../assets/services/dataEngineService.js?v=6.15';
import { exportVersionDiffText, versionService } from '../assets/services/versionService.js?v=6.15';
import { listImportBatches } from '../assets/data/importRepository.js?v=6.15';
import { setDataProfile } from '../assets/data/storage.js?v=6.15';
import { createLegacyJsonBackup, createZipBackup, restoreLegacyJsonBackup, restoreZipBackup } from '../assets/services/backupService.js?v=6.15';

import { quotaService } from '../assets/services/quotaService.js?v=6.15';
import { quotaEditValues } from '../assets/utils/quotaEditing.js?v=6.15';
import { boqService } from '../assets/services/boqService.js?v=6.15';
import { projectService } from '../assets/services/projectService.js?v=6.15';
import { costEstimationService, hasCostPrice } from '../assets/services/costEstimationService.js?v=6.15';
import { boqLibraryService } from '../assets/services/boqLibraryService.js?v=6.15';
import { suggestBoqDraft, suggestMissingPrices } from '../assets/services/aiAssistService.js?v=6.15';
import { tryLocalCommand } from '../assets/ai/localCommands.js?v=6.15';
import { quotaResourceService } from '../assets/services/quotaResourceService.js?v=6.15';
import { resourcePriceService } from '../assets/services/resourcePriceService.js?v=6.15';
import { resourceService } from '../assets/services/resourceService.js?v=6.15';

let sheetJs;

async function withImportEnvironment(run) {
  if (!sheetJs) {
    const context = vm.createContext({ ArrayBuffer, Uint8Array, DataView, TextEncoder, TextDecoder });
    const source = readFileSync(new URL('../assets/vendor/xlsx/xlsx.full.min.js', import.meta.url), 'utf8');
    vm.runInContext(source, context);
    sheetJs = context.XLSX;
  }
  const indexedDb = new Map();
  const local = new Map();
  const globals = {
    XLSX: sheetJs,
    window: { idbKeyval: {
      get: async key => structuredClone(indexedDb.get(key)),
      set: async (key, value) => indexedDb.set(key, structuredClone(value)),
    } },
    localStorage: {
      getItem: key => local.get(key) ?? null,
      setItem: (key, value) => local.set(key, String(value)),
    },
  };
  const originals = Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]);
  try {
    for (const [key, value] of Object.entries(globals)) {
      Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
    }
    return await run();
  } finally {
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  }
}

function workbookFromSheets(sheets) {
  const workbook = XLSX.utils.book_new();
  for (const [name, rows] of Object.entries(sheets)) {
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(rows), name);
  }
  return workbook;
}

function xlsxFile(workbook, name = '回归测试.xlsx') {
  const bytes = new Uint8Array(XLSX.write(workbook, { type: 'array', bookType: 'xlsx' }));
  return new File([bytes], name);
}

async function previewFile(file, targetType, options = {}) {
  const keepPercentFormat = targetType === 'material' || targetType === 'equipment';
  const workbook = await parseImportFile(file, { keepPercentFormat });
  const regions = detectImportRegions(workbook, { schema: getImportSchema(targetType) });
  return analyzeImport(regions, { targetType, ...options });
}

async function bundleParentBoundaries() {
  const header = ['层级', '编码', '名称', '单位', '工程量', '综合单价'];
  const workbook = workbookFromSheets({
    组合一: [header,
      ['清单', 'A', '池壁混凝土', 'm³', 2, 30],
      ['定额', 'QA', '池壁定额', 'm³', 4, 15],
      ['清单', 'B', '池底混凝土', '', 3, 60],
      ['定额', 'QB', '池底定额', 'm³', 3, 60],
    ],
    组合二: [header, ['定额', 'QC', '另一张表的定额', 'm³', 1, 90]],
  });
  const preview = await previewFile(xlsxFile(workbook), 'boq_quota_bundle');
  const report = await commitImport(preview);
  const [library, quotas, relations] = await Promise.all([
    boqLibraryRepo.all(), quotaRepo.all(), boqLibraryQuotaRelationRepo.all(),
  ]);
  assert.deepEqual({
    invalidRows: preview.rows.filter(row => !row.importable).map(row => [row.sheetName, row.sourceRowNumber]),
    committed: report.counts.committed,
    libraryCodes: library.map(row => row.code),
    quotaCodes: quotas.map(row => row.code),
    links: relations.map(row => [library.find(item => item.id === row.boqLibraryItemId)?.code, row.quotaSnapshot.code]),
  }, {
    invalidRows: [['组合一', 4], ['组合一', 5], ['组合二', 2]],
    committed: 2,
    libraryCodes: ['A'],
    quotaCodes: ['QA'],
    links: [['A', 'QA']],
  });
}

async function conflictingMaterialCode() {
  const workbook = workbookFromSheets({ 材料: [
    ['材料编码', '材料名称', '规格型号', '单位', '单价', '价格日期', '省'],
    ['SAME', '水泥', 'P.O 42.5', 't', 101, '2026-07-01', '四川'],
    ['SAME', '钢筋', 'HRB400', 't', 919, '2026-07-01', '四川'],
    ['OK', '河砂', '中砂', 't', 180, '2026-07-01', '四川'],
    ['OK', '河砂', '中砂', 't', 210, '2026-07-01', '四川'],
  ] });
  const preview = await reviewResourceImport(await previewFile(xlsxFile(workbook), 'material'));
  await commitImport(preview);
  const [resources, prices] = await Promise.all([resourceRepo.all(), resourcePriceRepo.all()]);
  const quoteOwners = new Map([[101, '水泥'], [919, '钢筋']]);
  const rejected = preview.rows.filter(row => row.data.code === 'SAME' && !row.importable);
  assert.deepEqual({
    hasConflict: rejected.some(row => row.issues.some(issue => issue.severity === 'error')),
    rejectedQuotes: prices.filter(price => rejected.some(row => row.data.unitPrice === price.unitPrice)).map(price => price.unitPrice),
    misplacedQuotes: prices.filter(price => quoteOwners.has(price.unitPrice)
      && resources.find(row => row.id === price.resourceId)?.name !== quoteOwners.get(price.unitPrice)).map(price => price.unitPrice),
    sandQuotes: prices.filter(price => resources.find(row => row.id === price.resourceId)?.code === 'OK').map(price => price.unitPrice).sort((a, b) => a - b),
  }, { hasConflict: true, rejectedQuotes: [], misplacedQuotes: [], sandQuotes: [180, 210] });
}

async function preserveExistingLibraryLinks() {
  const libraryItems = [
    { id: 'omitted', code: 'A01', name: '池壁混凝土', unit: 'm³', quotaItemIds: ['original'] },
    { id: 'unknown', code: 'A02', name: '池底混凝土', unit: 'm³', quotaItemIds: ['original'] },
  ];
  const originalQuota = { id: 'original', code: 'Q01', name: '混凝土定额', unit: 'm³', priceTotal: 42 };
  const relations = libraryItems.map(item => ({
    id: `link-${item.id}`, boqLibraryItemId: item.id, quotaItemId: 'original',
    quantityBasis: 'per_unit', quantityValue: 2.5, quotaSnapshot: { ...originalQuota, priceTotal: 38 },
  }));
  await boqLibraryRepo.replaceAll(libraryItems);
  await boqLibraryQuotaRelationRepo.replaceAll(relations);
  await quotaRepo.replaceAll([originalQuota, { id: 'other', code: 'Q02', name: '其他定额', unit: 'm³', priceTotal: 55 }]);
  const workbook = workbookFromSheets({
    未提供关联: [['清单编码', '清单名称', '单位'], ['A01', '池壁混凝土更新', 'm³']],
    未匹配定额: [['清单编码', '清单名称', '单位', '关联定额编码'], ['A02', '池底混凝土更新', 'm³', 'Q02,UNKNOWN-Q']],
  });
  const preview = await previewFile(xlsxFile(workbook), 'boq_library');
  const report = await commitImport(preview);
  const visibleIssues = [
    ...report.warnings,
    ...preview.issues.map(issue => issue.message),
    ...report.rows.flatMap(row => row.issues.map(issue => issue.message)),
  ];
  const savedRelations = await Promise.all(libraryItems.map(item => boqLibraryQuotaRelationRepo.byBoqLibraryItem(item.id)));
  assert.deepEqual({
    updatedName: (await boqLibraryRepo.findById('omitted'))?.name,
    quotaIds: (await Promise.all(libraryItems.map(item => boqLibraryRepo.findById(item.id)))).map(item => item.quotaItemIds),
    keptRelations: savedRelations.map(rows => rows.map(row => [row.id, row.quotaItemId, row.quantityValue, row.quotaSnapshot.priceTotal])),
    unknownRefVisible: visibleIssues.some(message => message.includes('UNKNOWN-Q')),
  }, {
    updatedName: '池壁混凝土更新',
    quotaIds: [['original'], ['original']],
    keptRelations: [[['link-omitted', 'original', 2.5, 38]], [['link-unknown', 'original', 2.5, 38]]],
    unknownRefVisible: true,
  });
}

async function explicitZeroProjectAmount() {
  await projectRepo.replaceAll([{ id: 'test-project', name: '项目金额测试', totalCost: 0 }]);
  const workbook = workbookFromSheets({ 清单: [
    ['清单编码', '项目名称', '单位', '工程量', '综合单价', '合价'],
    ['A01', '池壁混凝土', 'm³', 2, 30, 0],
    ['A02', '池底混凝土', 'm³', 3, 50, ''],
  ] });
  const preview = await previewFile(xlsxFile(workbook), 'project_boq', { amountRule: 'sourceAmount' });
  const report = await commitImport(preview, { projectId: 'test-project' });
  assert.deepEqual({
    previewAmounts: preview.rows.map(row => row.data.amount),
    storedAmounts: (await boqRepo.byProject('test-project')).map(row => row.amount),
    reportedTotal: report.domainResult.totalCost,
    projectTotal: (await projectRepo.findById('test-project')).totalCost,
  }, { previewAmounts: [0, 150], storedAmounts: [0, 150], reportedTotal: 150, projectTotal: 150 });
}

async function resourceTemplateFieldsAndPercentage() {
  const originalWriteFile = XLSX.writeFile;
  let exported;
  XLSX.writeFile = (workbook, name) => { exported = { workbook, name }; };
  try {
    await exportImportTemplate('equipment');
  } finally {
    XLSX.writeFile = originalWriteFile;
  }
  const stockPreview = await reviewResourceImport(await previewFile(xlsxFile(exported.workbook, exported.name), 'equipment'));
  await commitImport(stockPreview);

  const sheet = exported.workbook.Sheets[exported.workbook.SheetNames[0]];
  const [headers, stockRow] = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '' });
  const edits = { 编码: 'E-002', 设备名称: '轴流泵', 状态: 'inactive', 含税: 'yes', 税率: 0.13, 备注: '户外型', 价格备注: '三十日内有效' };
  const percentRow = Array.from(headers, (header, index) => edits[header] ?? stockRow[index]);
  const percentWorkbook = workbookFromSheets({ 设备: [headers, percentRow] });
  percentWorkbook.Sheets.设备[XLSX.utils.encode_cell({ r: 1, c: headers.indexOf('税率') })].z = '0%';
  const percentPreview = await reviewResourceImport(await previewFile(xlsxFile(percentWorkbook), 'equipment'));
  await commitImport(percentPreview);

  const [resources, prices] = await Promise.all([resourceRepo.all(), resourcePriceRepo.all()]);
  const actual = ['E-001', 'E-002'].map(code => {
    const resource = resources.find(row => row.code === code);
    const price = prices.find(row => row.resourceId === resource?.id);
    return {
      code, standard: resource?.standard, processStage: resource?.processStage, tags: resource?.tags, status: resource?.status,
      resourceNote: resource?.note, priceNote: price?.note, taxIncluded: price?.taxIncluded, taxRate: price?.taxRate,
      components: ['base', 'freight', 'installation', 'commissioning'].map(key => price?.components?.[key]),
    };
  });
  const sample = {
    standard: 'GB/T 24674', processStage: '污泥泵房', tags: ['泵', '污泥'],
    taxIncluded: true, taxRate: 13, components: [11000, 800, 800, 200],
  };
  assert.deepEqual(actual, [
    { ...sample, code: 'E-001', status: 'active', resourceNote: '', priceNote: '' },
    { ...sample, code: 'E-002', status: 'inactive', resourceNote: '户外型', priceNote: '三十日内有效' },
  ]);
}

async function priceValidityPeriods() {
  const july = ['M01', '水泥', 't', 430, '2026-07-01', '四川', '2026-07-01', '2026-07-31'];
  const august = [...july.slice(0, 6), '2026-08-01', '2026-08-31'];
  const workbook = workbookFromSheets({ 材料: [
    ['材料编码', '材料名称', '单位', '单价', '价格日期', '省', '生效日期', '失效日期'], july, august, july,
  ] });
  const preview = await reviewResourceImport(await previewFile(xlsxFile(workbook), 'material'));
  const report = await commitImport(preview);
  const periods = (await resourcePriceRepo.all()).map(price => [price.validFrom, price.validTo]).sort();
  assert.deepEqual({ periods, skipped: report.domainResult.counts.pricesSkipped }, {
    periods: [['2026-07-01', '2026-07-31'], ['2026-08-01', '2026-08-31']], skipped: 1,
  });
}

async function bareMaterialCsv() {
  const file = new File(['材料名称,单位\n河砂,吨\n'], '仅材料名称和单位.csv');
  const preview = await reviewResourceImport(await previewFile(file, 'material'));
  assert.deepEqual(preview.rows.filter(row => row.importable).map(row => [row.data.name, row.data.unit]), [['河砂', '吨']]);
  await commitImport(preview);
  assert.deepEqual((await resourceRepo.all()).map(row => [row.name, row.unit]), [['河砂', '吨']]);
  assert.deepEqual(await resourcePriceRepo.all(), []);
}

async function largeHeaderGrid() {
  const matrix = Array.from({ length: 170_001 }, () => ['水泥', 't', 200]);
  matrix[0] = ['资源信息', '', '单价'];
  matrix[1] = ['材料名称', '单位', '元/t'];
  const header = buildHeaderTree({
    sheetName: '大表', matrix, headerStart: 0, headerEnd: 1,
    merges: [{ s: { r: 0, c: 0 }, e: { r: 0, c: 1 } }],
  });
  assert.deepEqual(header.columns.map(column => column.displayName), ['资源信息 / 材料名称', '资源信息 / 单位', '单价']);
}

const boqHeader = ['清单编码', '项目名称', '单位', '工程量', '综合单价', '合价'];
const amountRows = [boqHeader, ['A01', '池壁混凝土', 'm³', 2, 30, 0], ['A02', '池底混凝土', 'm³', 3, 50, '']];

function sheetPreview(matrix, targetType = 'project_boq', amountRule = 'sourceAmount') {
  return analyzeImport(detectImportRegions({ sheets: [{ name: '明细', matrix }] }, { schema: getImportSchema(targetType) }), { targetType, amountRule });
}

async function amountLineageAndVersions() {
  await projectRepo.replaceAll([{ id: 'p', name: '清单项目' }, { id: 'q', name: '计算价' }]);
  const a = sheetPreview(amountRows);
  const opts = { projectId: 'p', sourceName: '同名.xlsx', batchId: 'batch-a' };
  const before = await planImport(a, opts);
  assert.equal(before.report.domainResult.totalCost, 150);
  assert.equal((await boqRepo.all()).length, 0);
  const first = await commitImport(a, { ...opts, expectedSignature: before.signature });
  assert.deepEqual(first.rows.map(r => r.status), ['created', 'created']);
  const stored = await boqRepo.byProject('p');
  assert.deepEqual(stored.map(l => [l.amount, l.sourceAmount, l.amountRule]), [[0, 0, 'sourceAmount'], [150, null, 'sourceAmount']]);
  const version = await versionService.createFromCurrent('p');
  assert.deepEqual([version.totalCost, ...version.lines.map(l => l.amount)], [150, 0, 150]);
  const facts = await dataFactRepo.all();
  assert.equal(facts.filter(f => f.sourceId === version.id && f.factType === 'category_cost').reduce((s, f) => s + f.payload.amount, 0), 150);
  const initial = await dataCandidateRepo.byProject('p');
  assert.deepEqual(initial.map(f => f.payload.amount), [0, 150]);
  const b = await commitImport(sheetPreview([boqHeader, ['B01','垫层','m³',1,70,'']]), { ...opts, batchId: 'batch-b' });
  assert.deepEqual((await dataCandidateRepo.byProject('p')).map(f => [f.sourceId, f.payload.code]), [[first.id,'A01'],[first.id,'A02'],[b.id,'B01']]);
  await dataEngineService.promoteCandidates([initial[0].id]);
  const reindex = await dataEngineService.ingestBOQ('p', { sourceId: first.id, sourceType: 'unified_table_import' });
  assert.deepEqual(reindex.candidates.map(f => f.id), [initial[1].id]);
  assert.deepEqual([reindex.report.scope, reindex.report.totalLines], ['batch', 2]);
  assert.equal((await dataCandidateRepo.byProject('p')).length, 2);
  await projectBoqQuotaRelationRepo.replaceAll([{ id: 'rel', projectId: 'p', projectBoqLineId: stored[0].id }]);
  const replaced = await commitImport(a, { ...opts, batchId: 'batch-c', mode: 'replace' });
  assert.equal(replaced.domainResult.replaced, 3);
  assert.deepEqual((await dataCandidateRepo.byProject('p')).map(f => f.sourceId), [replaced.id, replaced.id]);
  assert.equal((await projectBoqQuotaRelationRepo.all()).length, 0);
  assert.ok((await dataFactRepo.all()).some(f => f.lineageId === initial[0].lineageId));
  const correction = await versionService.createFromCurrent('p', { correctsVersionId: version.id, note: '按明细第2行核对' });
  assert.equal(correction.correctsVersionId, version.id);
  assert.deepEqual(await versionService.get(version.id), version);
  const restored = await versionService.restore(version.id);
  assert.equal(restored.totalCost, 150);
  assert.equal(restored.backup.totalCost, 150);
  assert.deepEqual((await boqRepo.byProject('p')).map(l => l.amount), [0, 150]);
  await commitImport(sheetPreview(amountRows, 'project_boq', 'calculated'), { projectId: 'q' });
  assert.equal((await projectRepo.findById('q')).totalCost, 210);
  assert.equal((await dataCandidateRepo.byProject('q')).reduce((s,f) => s + f.payload.amount, 0), 210);
  const calcVersion = await versionService.createFromCurrent('q');
  assert.equal((await versionService.restore(calcVersion.id)).totalCost, 210);
  const legacyLines = [0, null, ' ', '17.5'].map((amount,i) => ({
    id: 'legacy-'+i, name:'旧清单'+i, projectId:'p', qty:2, unitPrice:30, factor:2, amount,
  }));
  await boqRepo.replaceAll(legacyLines);
  const legacy = await versionService.createFromCurrent('p');
  assert.deepEqual(legacy.lines.map(row=>row.amount), [0,120,120,17.5]);
  assert.equal((await versionService.restore(legacy.id)).totalCost,257.5);

}

const quotaHeader = ['专业','清单名称','项目特征','单位','综合单价'];
const feature = '现场清理并按施工图要求完成基层处理及分层铺设，搭接、收口与成品保护按同一标准执行。';
async function quotaIdentitiesAndImpact() {
  const rows = [quotaHeader, ['建筑','池壁防水',feature+'3 mm','m²',80], ['建筑','池壁防水',feature+'4 mm','m²',100],
    ['建筑','池壁防水',feature+'3 mm','10m²',730]];
  const a = sheetPreview(rows, 'quota');
  assert.equal(a.counts.valid, 3);
  const first = await commitImport(a);
  const stock = await quotaRepo.all();
  assert.deepEqual(stock.map(q => q.priceTotal), [80,100,730]);
  const skipped = await commitImport(a, { updateExisting: false });
  assert.deepEqual(skipped.rows.map(r => [r.status,r.targetId]), first.rows.map(r => ['skipped',r.targetId]));
  assert.deepEqual([skipped.counts.committed, skipped.counts.notWritten], [0,3]);
  const changedInput = sheetPreview([quotaHeader, ['建筑','池壁防水',feature+'3 mm','m²',85]], 'quota');
  const plan = await planImport(changedInput);
  assert.ok(plan.report.rows[0].changes.some(c => c.field === 'priceTotal' && c.before === 80 && c.after === 85));
  await quotaRepo.update(stock[0].id,{priceTotal: 81});
  await assert.rejects(() => commitImport(changedInput, {expectedSignature:plan.signature}), {code:'IMPORT_REVIEW_CHANGED'});
  assert.equal((await quotaRepo.findById(stock[0].id)).priceTotal,81);
  const revised = await planImport(changedInput);
  await quotaRepo.update(stock[1].id,{priceTotal:102});
  await commitImport(changedInput, {expectedSignature:revised.signature});
  assert.deepEqual((await quotaRepo.all()).map(q=>q.priceTotal), [85,102,730]);
  await quotaRepo.upsert({...stock[0],id:'second-match'});
  const ambiguous = await planImport(changedInput);
  assert.equal(ambiguous.report.rows[0].status,'conflict');
  const chosen = await commitImport(changedInput,{choices:{[changedInput.rows[0].id]:'second-match'}});
  assert.equal(chosen.rows[0].targetId, 'second-match');
  assert.deepEqual([chosen.counts.committed, chosen.counts.conflict], [1,0]);
}

async function quotaEditionsAndRegions() {
  const header = ['定额编码', '清单名称', '单位', '综合单价', '适用地区', '定额版本', '币种'];
  const row = (code, price, region, edition, currency = 'CNY') => [code, '池壁卷材', '100m²', price, region, edition, currency];
  const variants = [row('W1', 100, '四川', '2024'), row('W1', 300, '浙江', '2026'), row('W2', 200, '四川', '2024'), row('W1', 25, '浙江', '2026', 'USD')];
  const initial = sheetPreview([header, ...variants], 'quota');
  assert.equal(initial.counts.valid, 4);
  await commitImport(initial);
  const stock = await quotaRepo.all();
  assert.deepEqual(stock.map(q => [q.code, q.priceTotal, q.applicableRegion, q.edition, q.currency]), variants.map(r => [r[0], ...r.slice(3)]));
  const again = sheetPreview([QUOTA_EXPORT_HEADERS, ...quotaExportRows(stock)], 'quota');
  assert.deepEqual((await planImport(again)).report.rows.map(r => r.targetId), stock.map(q => q.id));
  const partial = sheetPreview([header, row('W1', 150, '', '')], 'quota');
  const [conflict] = (await planImport(partial)).report.rows;
  assert.equal(conflict.status, 'conflict');
  assert.deepEqual(conflict.alternatives.map(r => [r.applicableRegion, r.edition]), [['四川','2024'],['浙江','2026']]);
  await commitImport(partial, { choices: { [partial.rows[0].id]: stock[0].id } });
  assert.deepEqual((await quotaRepo.all()).map(q => q.priceTotal), [150, 300, 200, 25]);
  await assert.rejects(quotaResourceService.applyComposition(stock[3].id), /CNY.*USD/);
  for (const source of [[variants[0], row('W1', 1, '', '')], [row('W1', 1, '', ''), variants[0]]]) {
    const preview = sheetPreview([header, ...source], 'quota');
    assert.equal(preview.rows.find(r => !r.data.edition).importable, false);
  }
  assert.equal(sheetPreview([header, row('W1', 999, '四川', '2024', 'ZZZ')], 'quota').counts.valid, 0);
  const bundleHeader = ['层级','编码','名称','单位','工程量','综合单价','适用地区','定额版本','币种'];
  const bundle = sheetPreview([bundleHeader, ['清单','L','池壁防水','m²',200],
    ['定额','W1','池壁卷材','100m²',2,310,'浙江','2026','CNY']], 'boq_quota_bundle');
  const receipt = await commitImport(bundle);
  assert.equal(receipt.rows[1].targetId, stock[1].id);
  const [link] = await boqLibraryQuotaRelationRepo.all();
  assert.deepEqual([link.quotaSnapshot.applicableRegion, link.quotaSnapshot.edition, link.quotaSnapshot.priceTotal], ['浙江','2026',310]);
  const invalidQty = sheetPreview([bundleHeader, ['清单','L','池壁防水','m²',200],
    ['定额','W1','池壁卷材','100m²','待核量',990,'浙江','2026','CNY']], 'boq_quota_bundle');
  assert.equal(invalidQty.rows[1].importable, false);
  await commitImport(invalidQty);
  assert.equal((await boqLibraryQuotaRelationRepo.all())[0].id, link.id);
  const editions = [row('W1', 1, '四川', '2026'), row('W1', 2, '浙江', '2024')];
  const additions = await planImport(sheetPreview([header, ...editions], 'quota'));
  assert.deepEqual(additions.report.rows.map(r => r.status), ['created','created']);
}

async function strictImportedPricesAndCurrency() {
  const columns = ['定额编码', '清单名称', '单位'];
  const q = { id: 'cn', code: 'W1', name: '池壁卷材', unit: 'm²', priceTotal: 1200 };
  await quotaRepo.replaceAll([q]);
  const textPrices = sheetPreview([[...columns, '综合单价'],
    ['W1', q.name, q.unit, '800～1,200'], ['W2', '询价说明', 'm²', '待询价（2026年）']], 'quota');
  assert.equal(textPrices.counts.valid, 0);
  assert.deepEqual(textPrices.rows.map(row => row.issues[0].code), ['invalid_price','invalid_price']);
  const mixed = sheetPreview([[...columns, '综合单价'], ['科学计数', '测试单价', '项', '1.25e3'],
    ['调减', '调减人工', '项', '（￥1,200.50）'], ['空白', '待补金额', '项', '—'], ['免收', '明确零价', '项', 0]], 'quota');
  await commitImport(mixed);
  assert.deepEqual((await quotaRepo.all()).slice(1).map(item => [item.priceTotal, item.priceStatus]),
    [[1250,'available'],[-1200.5,'adjustment'],[0,'missing'],[0,'zero']]);
  const dollar = sheetPreview([[...columns, '综合单价(USD)'], [q.code,q.name,q.unit,12]], 'quota');
  assert.equal(dollar.rows[0].data.currency, 'USD');
  assert.equal((await planImport(dollar)).report.rows[0].status, 'created');
  await commitImport(dollar);
  assert.equal((await quotaRepo.findById('cn')).priceTotal, 1200);
  assert.equal((await quotaRepo.all()).find(item => item.currency === 'USD').priceTotal, 12);
  for (const [header, value, currency] of [['综合单价(USD)',12,'CNY'],['综合单价','USD 12','CNY'],['综合单价(EUR)',15,'']]) {
    const invalid = sheetPreview([[...columns,header,'币种'], [q.code,q.name,q.unit,value,currency]], 'quota');
    assert.equal(invalid.rows[0].importable, false);
    assert.equal(invalid.rows[0].issues[0].code, 'invalid_currency');
  }
  await projectRepo.replaceAll([{id:'p',name:'人民币项目',currency:'CNY'}]);
  await boqRepo.upsert({id:'keep',projectId:'p',name:'已有报价',qty:2,unitPrice:60,amount:120});
  const foreignBoq = sheetPreview([['清单编码','项目名称','单位','工程量','综合单价(USD)'],['C1','待换汇清单','项',2,12]]);
  const result = await commitImport(foreignBoq,{projectId:'p',mode:'replace'});
  assert.equal(result.rows[0].issues[0].code,'boq_currency_mismatch');
  assert.deepEqual((await boqRepo.byProject('p')).map(line => [line.id,line.amount]), [['keep',120]]);
}

async function durableQuotaImportChoices() {
  const header = ['定额编码','清单名称','单位','综合单价','适用地区','定额版本'];
  const q = { id: 'cn', code:'W1', name:'池壁卷材', unit:'m²', priceTotal:1200, applicableRegion:'四川', edition:'2024' };
  await quotaRepo.replaceAll([q, {...q,id:'other',applicableRegion:'浙江',edition:'2026'}]);
  const preview = sheetPreview([header, [q.code,q.name,q.unit,9000], ['W2','其它材料','项',250]], 'quota');
  const id = preview.rows[0].id;
  const skip = { choices: { [id]:'skip' } };
  const previous = await planImport(preview, skip);
  assert.equal(previous.report.rows[0].status, 'skipped');
  await quotaRepo.remove('other');
  await assert.rejects(commitImport(preview, { ...skip, expectedSignature: previous.signature }), { code: 'IMPORT_REVIEW_CHANGED' });
  assert.equal((await planImport(preview, { choices: { [id]:'other' } })).report.rows[0].status, 'conflict');
  await commitImport(preview, skip);
  assert.equal((await quotaRepo.findById('cn')).priceTotal, 1200);
  const overlaps = sheetPreview([header, [q.code,q.name,q.unit,1400,'',q.edition],
    ['',q.name,q.unit,9000,q.applicableRegion,q.edition]], 'quota');
  assert.deepEqual((await planImport(overlaps)).report.rows.map(row => row.status), ['conflict','conflict']);
  await commitImport(overlaps, { choices: { [overlaps.rows[1].id]:'skip' } });
  assert.equal((await quotaRepo.findById('cn')).priceTotal, 1400);
}

async function concurrentQuotaEdits() {
  const original = await quotaService.save({ name: '定额并行核价', unit: '100m²', priceTotal: 80, work: '', edition: '2024' });
  const base = quotaEditValues(original);
  await quotaService.save({ id: original.id, priceTotal: 100 }, { editBase: base });
  const edited = await quotaService.save({ ...base, work: '基层清理' }, { editBase: base });
  assert.deepEqual([edited.priceTotal, edited.work, edited.priceHistory.map(event => event.price)], [100, '基层清理', [80, 100]]);
  await assert.rejects(quotaService.save({ ...base, priceTotal: 120 }, { editBase: base }), { code: 'QUOTA_EDIT_CONFLICT' });
  await assert.rejects(quotaService.save({ ...base, unit: 'm²' }, { editBase: base }), { code: 'QUOTA_EDIT_CONFLICT' });
  const fresh = quotaEditValues(edited);
  await quotaService.save({ ...fresh, priceTotal: 120 }, { editBase: fresh });
  await assert.rejects(quotaResourceService.applyComposition(original.id, { editBase: fresh }), { code: 'QUOTA_EDIT_CONFLICT' });
  await assert.rejects(quotaResourceService.applyComposition(original.id, { expectedComposition: { material: 99, equipment: 0 } }), { code: 'QUOTA_COMPOSITION_CHANGED' });
  const current = await quotaService.get(original.id);
  assert.deepEqual(current.priceHistory.map(event => event.price), [80, 100, 120]);
  const unchanged = await quotaService.save({ ...base, priceTotal: 120 }, { editBase: base });
  assert.deepEqual(unchanged, current);
  await quotaRepo.upsert({ id: 'old', name: '待补旧项', unit: '项', priceMissing: true, priceTotal: 0 });
  const old = quotaEditValues(await quotaService.get('old'));
  await quotaService.save({ ...old, priceTotal: 0 }, { editBase: old });
  const corrected = await quotaService.save({ ...old, rule: '按项计取' }, { editBase: old });
  assert.deepEqual([corrected.priceStatus, corrected.rule, corrected.priceHistory.length], ['zero', '按项计取', 1]);
}

async function concurrentStandardBoqEdits() {
  const quota = { id:'q', code:'Q1', name:'池壁防水', unit:'100m²', priceTotal:1200 };
  await quotaRepo.replaceAll([quota]);
  const saved = await boqLibraryService.save({ name:'池壁', code:'L1', unit:'m²', defaultQty:200, quotaItemIds:['q'] });
  const base = await boqLibraryService.get(saved.id);
  const header = ['层级','编码','名称','单位','工程量','综合单价'];
  await commitImport(sheetPreview([header, ['清单','L1','池壁','m²',200,15],
    ['定额','Q1',quota.name,quota.unit,2,1500]], 'boq_quota_bundle'));
  await boqLibraryService.save({ ...base, note:'只补备注' }, { editBase: base });
  const latest = await boqLibraryService.get(saved.id);
  assert.deepEqual([latest.note,latest.referenceUnitPrice,latest.quotaRelations[0].quotaSnapshot.priceTotal], ['只补备注',15,1500]);
  assert.equal(latest.sourceUnitPrice, 15);
  await assert.rejects(boqLibraryService.save({ ...base, defaultQty:800 }, { editBase: base }), { code:'BOQ_LIBRARY_EDIT_CONFLICT' });
  await assert.rejects(boqLibraryService.save({ ...base, note:'并发备注' }, { editBase: base }), { code:'BOQ_LIBRARY_EDIT_CONFLICT' });
  assert.equal((await boqLibraryService.get(saved.id)).defaultQty, 200);
}

async function receiptsAndRecovery() {
  await projectRepo.replaceAll([{ id:'p', name:'项目' }]);
  const a = sheetPreview(amountRows), options = {projectId:'p',batchId:'one'};
  const [first, same] = await Promise.all([commitImport(a,options), commitImport(a,options)]);
  assert.deepEqual(first.rows,same.rows);
  assert.equal((await boqRepo.all()).length,2);
  const ingest = dataEngineService.ingestBOQ;
  try {
    dataEngineService.ingestBOQ = async () => { throw new Error('测试索引中断'); };
    const pending = await commitImport(a,{...options,batchId:'two'});
    assert.deepEqual([pending.phases.business, pending.phases.index], ['committed','failed']);
  } finally { dataEngineService.ingestBOQ = ingest; }
  const recovered = await recoverImportBatch('two','index');
  assert.equal(recovered.phases.index,'done');
  assert.deepEqual([(await boqRepo.all()).length,(await dataCandidateRepo.all()).length], [4,4]);
  const records = await listImportBatches();
  assert.deepEqual(records.find(r=>r.id==='one'), first);
  setDataProfile('demo');
  assert.deepEqual(await listImportBatches(),[]);
  setDataProfile('personal');
  const adapter = { getStore:dbGetAll, setStore:dbSetAll };
  const zip = createRequire(import.meta.url)('../assets/vendor/fflate/fflate.cjs');
  const json = await createLegacyJsonBackup(adapter);
  const archive = await createZipBackup(adapter,{}, {zip});
  await dbSetAll('import_batches',[]);
  await restoreLegacyJsonBackup(JSON.parse(JSON.stringify(json)),adapter);
  assert.deepEqual(JSON.parse(JSON.stringify(await listImportBatches())),JSON.parse(JSON.stringify(records)));
  await dbSetAll('import_batches',[]);
  await restoreZipBackup(archive,adapter,{zip});
  assert.deepEqual(JSON.parse(JSON.stringify(await listImportBatches())),JSON.parse(JSON.stringify(records)));
}

async function rollbackAndUncertainty() {
  await projectRepo.replaceAll([{ id:'p',name:'中断' }]);
  const a = sheetPreview(amountRows);
  const adapter = window.idbKeyval;
  const set = adapter.set;
  adapter.set = async (key, value) => {
    if (key.endsWith(':import_batches')) throw new Error('批次凭据无法落盘');
    return set(key, value);
  };
  const unwritten = await commitImport(a, { projectId: 'p', batchId: 'no-receipt' });
  assert.equal(unwritten.receiptSaved, false);
  assert.equal(unwritten.counts.committed, 0);
  assert.deepEqual(await boqRepo.all(), []);
  adapter.set = set;
  for (const partial of [false,true]) {
    let failed = false;
    adapter.set = async (key, value) => {
      if (key.endsWith(':projects') && !failed) { failed=true; throw new Error('模拟项目写入失败'); }
      if (partial && failed && key.endsWith(':project_boq')) throw new Error('模拟回滚失败');
      return set(key,value);
    };
    const batchId = partial ? 'partial' : 'rolled-back';
    const receipt = await commitImport(a,{ projectId:'p',batchId });
    adapter.set = set;
    assert.equal(receipt.phases.business,partial ? 'partial_recovery' : 'rolled_back');
    assert.equal(receipt.counts.committed,partial ? null : 0);
    assert.equal(receipt.rows[0].status,partial ? 'uncertain' : 'rolled_back');
    if (!partial) {
      assert.deepEqual(await boqRepo.all(),[]);
      assert.equal((await recoverImportBatch(batchId,'business')).counts.committed,2);
    } else {
      const previous = await boqRepo.all();
      await recoverImportBatch(batchId,'business');
      assert.deepEqual(await boqRepo.all(), previous);
    }
  }
}

async function ambiguousBundleKeepsExistingRelations() {
  const h = ['层级','编码','名称','单位','工程量','综合单价'];
  const preview = sheetPreview([h, ['清单','A01','池底','m²',2,90], ['定额','Q01','防水','m²',2,90]], 'boq_quota_bundle');
  const initial = await commitImport(preview);
  const [original] = await quotaRepo.all();
  await quotaRepo.upsert({ ...original,id:'ambiguous-quota' });
  const before = await boqLibraryQuotaRelationRepo.all();
  const plan = await planImport(preview, {updateExisting:true});
  assert.deepEqual(plan.report.rows.map(r=>r.status), ['skipped','conflict']);
  assert.equal(plan.report.rows[1].alternatives.length,2);
  assert.deepEqual(await boqLibraryQuotaRelationRepo.all(),before);
  const fixed = await commitImport(preview,{choices:{[preview.rows[1].id]:'ambiguous-quota'}});
  assert.equal(fixed.rows[1].targetId,'ambiguous-quota');
  assert.equal(fixed.rows[0].targetId,initial.rows[0].targetId);
  assert.equal((await boqLibraryQuotaRelationRepo.all())[0].quotaItemId,'ambiguous-quota');
}

async function resourceTransactionFailure() {
  const input = sheetPreview([['材料编码','材料名称','规格型号','单位','单价','价格日期','省'],
    ['M01','水泥','42.5','t',430,'2026-07-01','四川']], 'material');
  const adapter = window.idbKeyval, set = adapter.set;
  let interrupted = false;
  adapter.set = async (key,value) => {
    if (key.endsWith(':resource_prices') && !interrupted) { interrupted=true; throw new Error('模拟交叉表写入中断'); }
    return set(key,value);
  };
  const batch = await commitImport(input, {batchId:'resource-failure'});
  adapter.set = set;
  assert.equal(batch.counts.committed,0);
  assert.equal(batch.rows[0].status,'rolled_back');
  assert.deepEqual(await resourceRepo.all(),[]);
  assert.equal((await recoverImportBatch(batch.id,'business')).rows[0].status,'created');
}

async function quotaExcelAndPriceTrace() {
  const breakdown = { 人工: 20, 材料: 20, 设备: 10, 机械: 8, 管理费: 6, 利润: 10, 风险: 6 };
  const item = {
    code: 'Q-015', name: '池底卷材', category: '企业分类', specialty: '建筑', unit: '10m²', feature: '3 mm', priceTotal: 100,
    useBreakdown: true, breakdown, tags: ['水池', '防水'], edition: '2026', applicableRegion: '四川', source: '企业核价表',
    priceNote: '现场核价', breakdownOrigin: '原始分项',
  };
  const data = [QUOTA_EXPORT_HEADERS, ...quotaExportRows([item])];
  const input = await previewFile(xlsxFile(workbookFromSheets({ 池底: data })), 'quota');
  const report = await commitImport(input, { batchId: 'price-trace', sourceName: '现场核价.xlsx' });
  const [row] = await quotaRepo.all();
  for (const key of Object.keys(item)) {
    if (key !== 'specialty') assert.deepEqual(row[key], item[key], key);
  }
  assert.deepEqual([row.unitBase, row.normalizedUnit, row.priceStatus, row.priceMissing], [10, 'm²', 'available', false]);
  const [origin] = (await quotaService.trace(row.id)).imports;
  assert.deepEqual(origin, { name: '现场核价.xlsx', sheet: '池底', row: 2, batchId: report.id });
  await projectRepo.replaceAll([{ id: 'p', name: '水池' }]);
  const line = await boqService.addFromQuota('p', row.id, 2);
  assert.deepEqual([line.unitPrice, line.amount], [100, 200]);
  await versionService.createFromCurrent('p', { name: '核价版' });
  await quotaService.save({ id: row.id, unit: 'm²', priceTotal: 90 }, { reason: '改用每平方米单价' });
  const edited = await quotaService.get(row.id);
  assert.deepEqual([edited.unitBase, edited.priceHistory.at(-1).beforeUnit, edited.priceHistory.at(-1).reason], [1, '10m²', '改用每平方米单价']);
  const trace = await quotaService.trace(row.id);
  assert.deepEqual([trace.projects[0].id, trace.projects[0].unitPrice, trace.versions[0].versionName, trace.versions[0].unitPrice], [line.id, 100, '核价版', 100]);
  assert.deepEqual([trace.versions[0].snapshots[0].priceTotal, trace.versions[0].snapshots[0].edition, trace.versions[0].snapshots[0].lastImport.batchId], [100,'2026','price-trace']);
  const reimport = sheetPreview([['专业','清单名称','项目特征','单位','综合单价'], [row.specialty,item.name,item.feature,'m²',95]], 'quota');
  const changed = await commitImport(reimport);
  assert.deepEqual([changed.counts.added, changed.counts.updated, (await quotaService.get(row.id)).breakdown], [0, 1, breakdown]);

  for (const [name, priceTotal] of [['待补',null], ['免费',0], ['扣减',-12]]) await quotaService.save({ name, priceTotal, unit: 'm²' });
  assert.deepEqual((await quotaService.list({ priceStatus: 'missing' })).map(q => q.name), ['待补']);
  for (const [status, name] of [['zero','免费'], ['adjustment','扣减']]) {
    const [quota] = await quotaService.list({ priceStatus: status });
    assert.equal(quota.name, name);
    assert.equal((await boqService.addFromQuota('p', quota.id, 2)).priceMissing, false);
  }
  const [blank] = await quotaService.list({ priceStatus: 'missing' });
  await quotaService.save({ id: blank.id, priceTotal: 80 });
  assert.deepEqual((await quotaService.list({ priceStatus: 'missing' })), []);
  assert.equal((await quotaService.get(blank.id)).priceHistory.at(-1).beforeStatus, 'missing');
}

async function quotaReplacementsAndLineReferences() {
  await projectRepo.replaceAll([{ id: 'p', name: '项目' }]);
  await quotaRepo.replaceAll([
    { id: 'base', name: '池壁防水', unit: '100m²', priceTotal: 1200 },
    { id: 'next', name: '每平米防水', unit: 'm²', priceTotal: 90 },
    { id: 'mass', name: '钢筋', unit: 't', priceTotal: 500 },
  ]);
  await boqRepo.replaceAll([{ id: 'line', projectId: 'p', name: '池壁', unit: '平方米', qty: 200, factor: 1, unitPrice: 40, pricingMode: 'composition' },
    { id: 'next-line', projectId: 'p', name: '预留项', qty: 0, amount: 0 }]);
  await projectBoqQuotaRelationRepo.replaceAll([{ id: 'old-rel', projectId: 'p', projectBoqLineId: 'line', quotaItemId: 'obsolete', quotaSnapshot: { priceTotal: 40 } }]);
  const scaled = await boqService.replaceQuota('line', 'base');
  assert.deepEqual([scaled.qty, scaled.unit, scaled.unitPrice, scaled.amount], [200, '平方米', 12, 2400]);
  assert.deepEqual((await boqRepo.all()).map(line => line.id), ['line','next-line']);
  const [relation] = await projectBoqQuotaRelationRepo.byBoqLine('line');
  assert.deepEqual([relation.quotaItemId, relation.quantityValue, relation.quotaSnapshot.priceTotal], ['base', .01, 1200]);
  await boqService.replaceQuota('line', 'next');
  const updated = await boqService.update('line', { qty: 3 });
  assert.deepEqual([updated.unitPrice, updated.amount, (await projectRepo.findById('p')).totalCost], [90, 270, 270]);
  assert.equal((await quotaService.usage('base')).projectLineCount, 0);
  assert.equal((await quotaService.usage('next')).projectLineCount, 1);
  assert.equal((await quotaService.list()).find(q => q.id === 'next').projectUsageCount, 1);
  await assert.rejects(boqService.replaceQuota('line', 'mass'), /工程量/);
  assert.equal((await boqRepo.findById('line')).quotaItemId, 'next');
  const measured = await boqService.replaceQuota('line', 'mass', { quantityInQuotaUnit: .25 });
  assert.deepEqual([measured.unit, measured.qty, measured.amount], ['t', .25, 125]);
  await quotaService.save({ id: 'mass', unit: '100kg', priceTotal: 50 });
  const metric = await boqService.replaceQuota('line', 'mass');
  assert.deepEqual([metric.unit, metric.qty, metric.unitPrice, metric.amount], ['t', .25, 500, 125]);
  await assert.rejects(quotaService.save({ id: 'mass', unit: '0kg' }), /计价基数/);
}

async function quotaUnitAndCurrencyAcrossEntryPoints() {
  const project = { id: 'p', name: '复核水厂', currency: 'CNY' };
  const quota = { id: 'cn', code: 'W1', name: '池壁卷材防水', unit: '100m²', priceTotal: 1200 };
  await projectRepo.replaceAll([project]);
  await quotaRepo.replaceAll([{ ...quota, id: 'fx', currency: 'USD', priceTotal: 300 }, quota]);
  const template = await boqLibraryService.save({ name: quota.name, unit: 'm²', defaultQty: 200, quotaItemIds: ['cn'] });
  const line = await boqLibraryService.applyToProject(template.id, 'p');
  const updated = await boqService.update(line.id, { unit: '100m²', qty: 2 });
  assert.deepEqual([updated.unitPrice, updated.amount], [1200, 2400]);
  assert.equal((await projectBoqQuotaRelationRepo.byBoqLine(line.id))[0].quantityValue, 1);
  await assert.rejects(boqService.update(line.id, { unit: 't' }), /换算/);
  assert.equal((await boqRepo.findById(line.id)).unit, '100m²');
  const previousConfirm = globalThis.confirm, previousAlert = globalThis.alert;
  const messages = [];
  try {
    globalThis.confirm = () => true;
    globalThis.alert = message => messages.push(message);
    const command = await tryLocalCommand('给复核水厂加池壁卷材防水 200 m²');
    await command.actions[0].onClick();
  } finally {
    globalThis.confirm = previousConfirm;
    globalThis.alert = previousAlert;
  }
  assert.match(messages[0], /已新增/);
  const added = (await boqRepo.byProject('p')).at(-1);
  assert.deepEqual([added.quotaItemId, added.qty, added.unit, added.amount], ['cn', 200, 'm²', 2400]);
  const draft = await suggestBoqDraft(project, quota.name);
  assert.deepEqual(draft.suggestions.map(row => row.quotaId), ['cn']);
  const missing = await suggestMissingPrices([{ id: 'mp', projectId: 'p', name: quota.name, unit: 'm²' }], { project });
  assert.equal(missing.suggestions[0].suggestedPrice, 12);
  await assert.rejects(boqService.importLines('p', [{ ...quota, quotaItemId: 'fx', qty: 2, unitPrice: 300 }]), /币种/);
  await quotaRepo.upsert({ ...quota, id: 'later', priceTotal: 1300, edition: '2026' });
  const imported = await boqService.importLines('p', [{ ...quota, quotaItemId: 'later', qty: 2, unitPrice: 1300 }]);
  assert.deepEqual([imported.lines[0].quotaItemId, imported.lines[0].amount], ['later', 2600]);
  const [snapshot] = await projectBoqQuotaRelationRepo.byBoqLine(imported.lines[0].id);
  assert.deepEqual([snapshot.quotaItemId, snapshot.quotaSnapshot.edition], ['later', '2026']);
}

async function bundleVariantsAndPriceOnlySync() {
  const original = { id: 'q', code: 'Q1', name: '池壁卷材', unit: '10m²', feature: '3 mm', priceTotal: 80, useBreakdown: true, breakdown: { 人工: 30, 材料: 50 } };
  await quotaRepo.replaceAll([original]);
  const header = ['层级','编码','名称','项目特征','单位','工程量','综合单价'];
  const parent = ['清单','C1','池壁','垂直面','m²',2,100];
  const bundle = child => sheetPreview([header, parent, child], 'boq_quota_bundle');
  const first = await commitImport(bundle(['定额','Q1',original.name,'4 mm','m²',2,100]));
  assert.equal(first.domainResult.quotaAdded, 1);
  assert.ok(first.rows[1].issues.some(issue => issue.message.includes('单独建项')));
  const variant = (await boqLibraryQuotaRelationRepo.all())[0].quotaSnapshot;
  assert.deepEqual([variant.feature, variant.unit, variant.priceTotal], ['4 mm','m²',100]);
  assert.deepEqual(await quotaRepo.findById('q'), original);
  const update = bundle(['定额','Q1',original.name,'3 mm','10m²',.2,100]);
  const options = { updateExisting: true };
  const plan = await planImport(update, options);
  await quotaRepo.update('q', { breakdown: { 人工: 45, 材料: 35 } });
  await assert.rejects(commitImport(update, { ...options, expectedSignature: plan.signature }), { code: 'IMPORT_REVIEW_CHANGED' });
  assert.equal((await quotaRepo.findById('q')).priceTotal, 80);
  const latest = await planImport(update, options);
  await commitImport(update, { ...options, expectedSignature: latest.signature });
  const quota = await quotaRepo.findById('q');
  const [relation] = await boqLibraryQuotaRelationRepo.all();
  assert.deepEqual([quota.priceTotal, quota.breakdown.人工, quota.breakdown.材料, relation.quotaSnapshot.breakdown.材料, relation.quantityValue], [100,45,35,35,.1]);
  assert.equal((await quotaRepo.all()).length, 2);
}

async function bundleKeepsExplicitTotalWithoutParentQuantity() {
  const h = ['层级','编码','名称','单位','工程量','综合单价','合价'];
  const preview = sheetPreview([h, ['清单','L1','池壁防水','m²','',120],
    ['定额','Q1','防水实际用量','m²',3,120]], 'boq_quota_bundle');
  const receipt = await commitImport(preview);
  assert.match(receipt.rows[1].issues[0].message, /总套用量/);
  const [item] = await boqLibraryRepo.all();
  const [link] = await boqLibraryQuotaRelationRepo.byBoqLibraryItem(item.id);
  assert.deepEqual([link.quantityBasis,link.quantityValue,link.sourceQty,link.sourceAmount], ['total',3,3,null]);
  await projectRepo.replaceAll([{ id:'p', name:'项目' }]);
  await assert.rejects(boqLibraryService.applyToProject(item.id, 'p'), /工程量/);
  await boqLibraryService.save({ id:item.id, defaultQty:10 });
  const line = await boqLibraryService.applyToProject(item.id, 'p');
  assert.deepEqual([line.unitPrice, line.amount], [36,360]);
}

async function standardBoqExcelPreservesEverySnapshot() {
  const base = { id:'q', code:'W01', name:'卷材防水', unit:'100m²', priceTotal:1200, applicableRegion:'四川', edition:'2024' };
  await quotaRepo.replaceAll([base, {...base, id:'other', applicableRegion:'浙江', edition:'2026', priceTotal:2600}]);
  const source = { sourceName: '不同报价'.repeat(9000) + '📄', rowNumber:4 };
  const library = await boqLibraryService.save({ code:'L1', name:'池壁防水', defaultQty:200, unit:'m²',
    quotaRelations: [
      { quotaItemId:'q', quantityBasis:'per_unit', quantityValue:0.01, quotaSnapshot:base, source },
      { quotaItemId:'q', quantityBasis:'total', quantityValue:2, adjustmentFactor:0.5, quotaSnapshot:{...base, priceTotal:1200} },
    ] });
  assert.equal((await boqLibraryService.get(library.id)).referenceUnitPrice, 18);
  let exported;
  const originalWriteFile = XLSX.writeFile;
  XLSX.writeFile = book => { exported = book; };
  try { await exportBoqLibraryExcel(await boqLibraryService.list()); }
  finally { XLSX.writeFile = originalWriteFile; }
  const details = XLSX.utils.sheet_to_json(exported.Sheets[BOQ_SNAPSHOT_SHEET], { header:1 });
  assert.ok(details.length > 2, 'large snapshots are split to fit Excel cells');
  const file = xlsxFile(exported);
  await boqLibraryRepo.replaceAll([]);
  await boqLibraryQuotaRelationRepo.replaceAll([]);
  await quotaRepo.update('q',{priceTotal:2500});
  const preview = await previewFile(file,'boq_library');
  assert.equal(preview.counts.valid, 1);
  const plan = await planImport(preview);
  assert.equal(plan.report.rows[0].snapshotChanges.after.length, 2);
  await commitImport(preview,{expectedSignature:plan.signature});
  const [restored] = await boqLibraryService.list();
  assert.equal(restored.referenceUnitPrice, 18);
  assert.deepEqual(restored.quotaRelations.map(link => [link.quotaItemId,link.quantityBasis,link.quantityValue,link.adjustmentFactor,link.quotaSnapshot.priceTotal]),
    [['q','per_unit',0.01,1,1200],['q','total',2,0.5,1200]]);
  assert.deepEqual(restored.quotaRelations[0].source,source);

  await quotaRepo.replaceAll([]);
  await commitImport(preview);
  const [detached] = await boqLibraryService.list();
  assert.ok(detached.quotaRelations.every(link => link.referenceStatus === 'snapshot' && !link.quotaItemId));
  await projectRepo.upsert({id:'p',name:'临时项目'});
  assert.equal((await boqLibraryService.applyToProject(detached.id,'p')).amount, 3600);
  const damaged = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(damaged, exported.Sheets['清单库'], '清单库');
  assert.equal((await previewFile(xlsxFile(damaged),'boq_library')).rows[0].issues[0].code, 'invalid_quota_snapshot');
}

function lineCostInputs(line) {
  return {
    code: line.code,
    unit: line.unit,
    qty: line.qty,
    unitPrice: hasCostPrice(line) ? Number(line.costUnitPrice) : null,
    source: line.costSource || '',
    reference: line.costSourceRef || null,
    note: line.costNote || '',
    reviewStatus: line.costReviewStatus || '',
    included: line.costIncluded !== false,
  };
}

async function costVersionsRestoreHistoricalInputsAndRecoverWorkingDraft() {
  const projectId = 'cost-version-project';
  const historyId = 'cost-history-project';
  const pricing = { currency: 'CNY', pricingRegion: { province: '江苏' } };
  await projectRepo.replaceAll([
    { id: projectId, name: '设备成本测算', ...pricing },
    { id: historyId, name: '设备历史成本', status: 'archived', ...pricing },
  ]);
  const pump = await resourceService.save({ name: '提升泵', unit: '台', resourceType: 'equipment' });
  const price = await resourcePriceService.save({
    resourceId: pump.id, sourceType: 'supplier_quote', priceBasis: 'delivered', unitPrice: 600,
    currency: pricing.currency, region: pricing.pricingRegion, priceDate: '2000-01-01',
  });
  await boqRepo.replaceAll([
    { id: 'pump', projectId, code: 'EQ01', name: '提升泵', unit: '台', qty: 2, factor: 1, unitPrice: 1000, amount: 2000 },
    { id: 'zero', projectId, code: 'EQ02', name: '随设备提供的配件', unit: '项', qty: 1, factor: 1, unitPrice: 100, amount: 100 },
    { id: 'spare', projectId, code: 'EQ03', name: '备用电机', unit: '台', qty: 1, factor: 1, unitPrice: 250, amount: 250 },
    { id: 'pump-quote-b', projectId: historyId, code: 'EQ01', name: '提升泵', unit: '台', costUnitPrice: 700 },
  ]);
  await costEstimationService.updateLine('pump', {
    costUnitPrice: 600,
    costSource: 'resource',
    costSourceRef: { id: `resource:${price.id}`, sourceId: price.id, type: 'resource', label: '提升泵厂家报价', unitPrice: 600 },
    costReviewStatus: 'reviewed',
    costNote: '按第一轮厂家报价覆价',
  });
  await costEstimationService.updateLine('zero', { costUnitPrice: 0, costSource: 'manual', costIncluded: false });
  await costEstimationService.updateSettings(projectId, {
    taxRate: 10, measureRate: 5, targetProfitRate: 12, riskCostRatio: 86, quoteFactorRate: 75,
    provisionalAmount: 30, otherAmount: 20, recoveryAmount: 10,
  });
  const historical = await costEstimationService.load(projectId);
  assert.equal(historical.summary.directCost, 1200);
  assert.equal(historical.summary.totalCost, 1430);
  const version = await versionService.createFromCurrent(projectId, { name: '首次核价' });
  assert.equal(version.lines[0].costAmount, 1200);

  await boqService.update('pump', { qty: 3 });
  assert.equal((await costEstimationService.load(projectId)).summary.directCost, 1800);
  await costEstimationService.updateLine('pump', {
    costUnitPrice: 700,
    costSource: 'history',
    costSourceRef: { id: 'history:pump-quote-b', sourceId: 'pump-quote-b', type: 'history', label: '历史项目提升泵', unitPrice: 700 },
    costReviewStatus: 'pending',
    costNote: '第二轮依据待复核',
  });
  await costEstimationService.updateLine('zero', { costIncluded: true });
  await costEstimationService.updateLine('spare', { costUnitPrice: 100, costSource: 'manual' });
  await costEstimationService.updateSettings(projectId, {
    taxRate: 6, measureRate: 3, targetProfitRate: 9, riskCostRatio: 94, quoteFactorRate: 77, otherAmount: 5,
  });
  const draft = await costEstimationService.load(projectId);
  assert.equal(draft.summary.directCost, 2200);

  const result = await versionService.restore(version.id);
  const restored = await costEstimationService.load(projectId);
  assert.deepEqual(restored.lines.map(lineCostInputs), historical.lines.map(lineCostInputs), '恢复当时的覆价、依据、复核状态和纳入范围');
  assert.deepEqual(restored.settings, historical.settings, '恢复当时的取费与利润设置');
  assert.deepEqual(restored.summary, historical.summary, '按保存版本时的工程量和取费口径复算');
  assert.equal(result.backup.backupOfRestoreId, version.id);
  assert.equal(result.backup.lines[0].costAmount, 2100);
  assert.ok(await versionService.get(result.backup.id), '自动备份可从版本记录中读取');

  await versionService.restore(result.backup.id);
  const recovered = await costEstimationService.load(projectId);
  assert.deepEqual(recovered.lines.map(lineCostInputs), draft.lines.map(lineCostInputs));
  assert.deepEqual(recovered.settings, draft.settings);
  assert.deepEqual(recovered.summary, draft.summary);
}

async function legacyVersionsOnlyCarryConfirmedLineCosts() {
  const projectId = 'legacy-cost-project';
  const line = (id, code, name, unit, extra = {}) => ({ id, code, name, unit, projectId, qty: 2, factor: 1, unitPrice: 1000, amount: 2000, ...extra });
  const gateValve = id => line(id, 'C', '闸阀', '个', { feature: 'DN100 法兰连接' });
  const liner = (id, unit, sourceUnitName) => line(id, 'F', '衬板', unit, { feature: '3 mm', sourceUnitName });
  const historyId = 'legacy-history-project';
  const pricing = { currency: 'CNY', pricingRegion: { province: '江苏' } };
  await projectRepo.replaceAll([
    { id: projectId, name: '旧报价版本恢复', ...pricing },
    { id: historyId, name: '旧报价覆价依据', status: 'archived', ...pricing },
  ]);
  await versionRepo.upsert({
    id: 'legacy-version', projectId, name: '无成本快照的历史报价',
    lines: [
      line('same', 'A', '提升泵', '台'),
      line('changed-unit', 'B', '鼓风机', '台'),
      gateValve('older-duplicate'),
      line('deleted-from-draft', 'D', '流量计', '套'),
      liner('older-liner', 'm²', '泵房'),
    ],
  });
  const present = [
    line('same', 'A', '提升泵', '台', { qty: 3, amount: 3000 }),
    line('changed-unit', 'B', '鼓风机', '100台'),
    gateValve('copy-one'),
    gateValve('copy-two'),
    line('draft-only', 'E', '投药泵', '台'),
    liner('current-liner', '平方米', '泵房'),
    liner('other-liner', '平方米', '进水井'),
  ];
  const history = present.map((row, index) => ({
    ...row, id: `historical-${row.id}`, projectId: historyId, costUnitPrice: 600 + index * 100,
  }));
  await boqRepo.replaceAll([...present, ...history]);
  for (const [index, row] of present.entries()) {
    await costEstimationService.updateLine(row.id, {
      costUnitPrice: 600 + index * 100,
      costSource: 'history',
      costSourceRef: { id: `history:${history[index].id}`, sourceId: history[index].id, type: 'history', label: `历史成本 ${row.name}`, unitPrice: 600 + index * 100 },
      costReviewStatus: 'reviewed',
      costNote: `当前工作稿 ${row.id}`,
    });
  }
  await costEstimationService.updateSettings(projectId, { taxRate: 0, measureRate: 6 });
  const draft = await costEstimationService.load(projectId);

  const result = await versionService.restore('legacy-version');
  const restored = await costEstimationService.load(projectId);
  const [confirmed, differentUnit, duplicate, noMatch, sameScope] = restored.lines;
  const unconfirmed = [differentUnit, duplicate, noMatch];
  assert.deepEqual(lineCostInputs(confirmed), { ...lineCostInputs(draft.lines[0]), qty: 2 }, '只能把现行成本沿用到身份与单位均确认的清单');
  assert.deepEqual(lineCostInputs(sameScope), { ...lineCostInputs(draft.lines[5]), unit: 'm²' }, '行 ID 已变更时，只沿用在两边都唯一且单位同口径的清单成本');
  assert.deepEqual(unconfirmed.map(row => [row.code, row.unit, hasCostPrice(row)]), [['B', '台', false], ['C', '个', false], ['D', '套', false]]);
  assert.ok(unconfirmed.every(row => !row.costSourceRef && !row.costReviewStatus));
  assert.deepEqual(restored.settings, draft.settings, '旧版本沿用恢复时的取费设置');
  assert.equal(restored.summary.directCost, 3400);

  await versionService.restore(result.backup.id);
  const recovered = await costEstimationService.load(projectId);
  assert.deepEqual(recovered.lines.map(lineCostInputs), draft.lines.map(lineCostInputs), '单位变化、身份歧义和工作稿独有清单的成本仍可从备份恢复');
  assert.deepEqual(recovered.settings, draft.settings);
  assert.deepEqual(recovered.summary, draft.summary);
}

async function costVersionBackupRetainsFeesWithNoCurrentRows() {
  const projectId = 'cost-fees-only';
  await projectRepo.upsert({ id: projectId, name: '清单为空的取费工作稿' });
  await boqRepo.upsert({ id: 'pump', projectId, name: '提升泵', unit: '台', qty: 1, factor: 1, unitPrice: 1000, amount: 1000 });
  const originalSettings = (await costEstimationService.load(projectId)).settings;
  const version = await versionService.createFromCurrent(projectId);
  await boqService.remove('pump');
  const draftSettings = await costEstimationService.updateSettings(projectId, { taxRate: 13, measureRate: 0, provisionalAmount: 35 });

  const result = await versionService.restore(version.id);
  assert.ok(result.backup, '只有取费参数的工作稿也需要恢复前备份');
  assert.equal(result.backup.lineCount, 0);
  assert.deepEqual((await costEstimationService.load(projectId)).settings, originalSettings, '保存时使用的默认取费同样可恢复');

  await versionService.restore(result.backup.id);
  const recovered = await costEstimationService.load(projectId);
  assert.deepEqual(recovered.lines, []);
  assert.deepEqual(recovered.settings, draftSettings);
  assert.equal(recovered.summary.totalCost, 39.55);
}

async function quoteDiffKeepsLineIdentityAcrossOrderingAndRestore() {
  const projectId = 'diff-usd';
  const baseLine = { projectId, quotaItemId: 'shared', code: '001', name: '管道', unit: 'm', factor: 1 };
  const a = { ...baseLine, id: 'a', sourceUnitName: '泵房', sourceSectionName: '进水管', qty: 2, unitPrice: 10, amount: 20 };
  const b = { ...baseLine, id: 'b', sourceUnitName: '出水井', sourceSectionName: '出水管', qty: 3, unitPrice: 30, amount: 90 };
  await projectRepo.upsert({ id: projectId, name: '美元项目', currency: 'USD' });
  await boqRepo.replaceAll([a, b]);
  const original = await versionService.createFromCurrent(projectId);
  await boqRepo.replaceAll([b, a]);
  const reordered = await versionService.createFromCurrent(projectId);
  const same = await versionService.compare(original.id, reordered.id);
  assert.deepEqual([same.added, same.removed, same.modified], [[], [], []]);

  await boqRepo.replaceAll([{ ...b, feature: 'DN150', unitPrice: 33, amount: 99 }]);
  const revised = await versionService.createFromCurrent(projectId);
  const diff = await versionService.compare(original.id, revised.id);
  assert.deepEqual(diff.removed.map(line => line.id), ['a']);
  assert.deepEqual(diff.modified.map(item => [item.right.id, item.changes.map(change => change.field)]),
    [['b', ['feature', 'unitPrice', 'amount']]]);
  const report = exportVersionDiffText(diff);
  assert.match(report, /USD/);
  assert.match(report, /泵房 \/ 进水管｜管道/);
  assert.match(report, /综合单价 \$ 30\.00 -> \$ 33\.00/);
  assert.doesNotMatch(report, /¥/);

  await versionService.restore(original.id);
  const restored = await versionService.createFromCurrent(projectId);
  assert.notDeepEqual(restored.lines.map(line => line.id), original.lines.map(line => line.id));
  assert.equal((await versionService.compare(original.id, restored.id)).added.length, 0);
  await boqService.duplicateLine(restored.lines[1].id);
  const withCopy = await versionService.createFromCurrent(projectId);
  const copied = await versionService.compare(original.id, withCopy.id);
  assert.deepEqual([copied.added.length, copied.removed.length, copied.modified.length], [1, 0, 0]);
}

async function legacyCostRestoreRejectsReplacementsAndRecognizesBlankCodes() {
  const projectId = 'legacy-original-items';
  const original = { id: 'skirting', projectId, name: 'PVC 踢脚线', unit: 'm', qty: 10, unitPrice: 30 };
  const uncoded = { id: 'uncoded', projectId, name: '预留套管', unit: '个', qty: 2, unitPrice: 100 };
  await projectRepo.upsert({ id: projectId, name: '历史报价' });
  await versionRepo.upsert({ id: 'legacy-items', name: '旧格式', projectId, lines: [original, uncoded] });
  await boqRepo.replaceAll([
    { ...original, name: '不锈钢踢脚线', costUnitPrice: 65, costReviewStatus: 'reviewed' },
    { ...uncoded, costUnitPrice: 80, costReviewStatus: 'reviewed' },
  ]);
  const { backup } = await versionService.restore('legacy-items');
  const first = await boqRepo.byProject(projectId);
  assert.equal(hasCostPrice(first[0]), false);
  assert.equal(backup.lines[0].costUnitPrice, 65);
  assert.equal(first[1].costUnitPrice, 80);
  await versionService.restore('legacy-items');
  const second = await boqRepo.byProject(projectId);
  assert.notEqual(second[1].id, first[1].id);
  assert.equal(second[1].costUnitPrice, 80);
  assert.equal(second[1].costReviewStatus, 'reviewed');
}

async function interruptedVersionRestoreKeepsWorkingDraft() {
  await projectRepo.upsert({ id:'p', name:'检测工程' });
  await quotaRepo.upsert({ id:'q', name:'整项检测', unit:'项', priceTotal:100 });
  const template = await boqLibraryService.save({ name:'池壁检测', unit:'m²', defaultQty:3,
    quotaRelations:[{ quotaItemId:'q', quantityBasis:'total', quantityValue:1 }] });
  const line = await boqLibraryService.applyToProject(template.id,'p');
  await costEstimationService.updateLine(line.id, { costUnitPrice: 20, costSource: 'manual', costReviewStatus: 'reviewed' });
  await costEstimationService.updateSettings('p', { taxRate: 6 });
  const version = await versionService.createFromCurrent('p');
  await boqService.update(line.id, { factor:1.5 });
  await costEstimationService.updateLine(line.id, { costUnitPrice: 30, costReviewStatus: 'pending' });
  await costEstimationService.updateSettings('p', { taxRate: 9 });
  const repos = [boqRepo, projectBoqQuotaRelationRepo, projectRepo, versionRepo, dataCandidateRepo, dataFactRepo, dataQualityReportRepo, dataJobRepo];
  const state = () => Promise.all(repos.map(repo => repo.all()));
  const before = await state();
  const adapter = window.idbKeyval, set = adapter.set;
  let interrupted = false;
  adapter.set = async (key, value) => {
    if (key.endsWith(':project_boq_quota_relations') && !interrupted) {
      interrupted = true;
      throw new Error('模拟定额关系写入中断');
    }
    return set(key,value);
  };
  try { await assert.rejects(versionService.restore(version.id), /写入中断/); }
  finally { adapter.set = set; }
  assert.equal(interrupted,true);
  assert.deepEqual(await state(),before);
  const restored = await versionService.restore(version.id);
  assert.deepEqual([restored.totalCost,restored.backup.totalCost], [100,150]);
  const [updated] = await boqRepo.byProject('p');
  assert.notEqual(updated.id,line.id);
  assert.deepEqual([updated.costUnitPrice, updated.costReviewStatus, (await projectRepo.findById('p')).costSettings.taxRate], [20, 'reviewed', 6]);
  assert.equal((await projectBoqQuotaRelationRepo.byBoqLine(updated.id)).length,1);
  assert.equal((await boqService.update(updated.id,{qty:4})).amount,100);
}

async function caseLifecycleChangesCommitTogether() {
  const project = {
    id: 'case-transaction', name: '待收录工稿', type: '污水厂', status: 'doing', totalCost: 300,
    currency: 'CNY', region: '江苏', priceYear: '2026', stage: '投标报价', taxIncluded: false, costScope: '建安工程费',
  };
  await projectRepo.upsert(project);
  await boqRepo.upsert({ id: 'case-line', projectId: project.id, code: '001', name: '管道', unit: 'm', qty: 3, unitPrice: 100, amount: 300 });
  const originalVersion = await versionService.createFromCurrent(project.id);
  const repos = [projectRepo, boqRepo, versionRepo, dataFactRepo, dataQualityReportRepo, dataJobRepo,
    dataCandidateRepo, projectLifecycleEventRepo, indicatorRepo];
  const readState = () => Promise.all(repos.map(repo => repo.all()));
  const saveCase = () => projectService.save({ ...project, name: '收录确认名称', status: 'archived' });
  const draftState = await readState();
  const adapter = window.idbKeyval;
  const set = adapter.set;
  async function failIndicatorWrite(operation) {
    let interrupted = false;
    adapter.set = async (key, value) => {
      if (!interrupted && key.endsWith(':indicators')) {
        interrupted = true;
        throw new Error('模拟指标写入中断');
      }
      return set(key, value);
    };
    try { await assert.rejects(operation, /写入中断/); }
    finally { adapter.set = set; }
    assert.ok(interrupted);
  }
  await failIndicatorWrite(saveCase);
  assert.deepEqual(await readState(), draftState);

  const [archived, repeated] = await Promise.all([saveCase(), projectService.archive(project.id)]);
  assert.equal(archived.status, 'archived');
  assert.equal(archived.name, '收录确认名称');
  const snapshotId = archived.archivedSnapshotVersionId;
  assert.equal(repeated.archivedSnapshotVersionId, snapshotId);
  assert.equal((await versionRepo.byProject(project.id)).length, 2);
  assert.equal((await versionRepo.findById(snapshotId)).projectSnapshot.name, '收录确认名称');
  const caseRecords = async repo => (await repo.all()).filter(row => row.projectId === project.id && row.sourceType === 'archived_project');
  assert.ok((await caseRecords(dataFactRepo)).some(row => row.factType === 'project_cost' && row.versionId === snapshotId));
  assert.ok((await caseRecords(dataQualityReportRepo)).some(row => row.versionId === snapshotId));
  assert.equal((await caseRecords(dataJobRepo)).length, 1);
  assert.ok((await indicatorRepo.all()).some(row => row.sampleProjectIds?.includes(project.id)));
  assert.deepEqual((await projectLifecycleEventRepo.byProject(project.id)).map(row => row.type), ['archived']);
  await assert.rejects(versionService.remove(snapshotId), /归档版本不能删除/);
  await versionService.remove(originalVersion.id);
  assert.equal(await versionRepo.findById(originalVersion.id), null);

  const archivedState = await readState();
  await failIndicatorWrite(() => projectService.unlockForRevision(project.id, '复核工程量'));
  assert.deepEqual(await readState(), archivedState);
  const unlocked = await projectService.unlockForRevision(project.id, '复核工程量');
  assert.deepEqual([unlocked.status, unlocked.revisionCount, unlocked.unlockReason], ['doing', 1, '复核工程量']);
  assert.ok(await versionRepo.findById(snapshotId));
  assert.equal((await caseRecords(dataFactRepo)).length, 0);
  assert.equal((await caseRecords(dataQualityReportRepo)).length, 0);
  assert.equal((await caseRecords(dataJobRepo)).length, 0);
  assert.equal((await indicatorRepo.all()).some(row => row.sampleProjectIds?.includes(project.id)), false);
  assert.deepEqual((await projectLifecycleEventRepo.byProject(project.id)).map(row => row.type), ['archived', 'unlocked_for_revision']);
}

async function resourceCopiesAndBackups() {
  const quota = await quotaService.save({ name: '含卷材定额', unit: 'm²', priceTotal: 80 });
  await resourceRepo.replaceAll([{ id: 'mat', name: '卷材', resourceType: 'material', status: 'active', unit: 'm²' }]);
  const base = { resourceId: 'mat', sourceType: 'official', priceBasis: 'delivered', region: { province: '四川' } };
  const old = await resourcePriceService.save({ ...base, unitPrice: 80, priceDate: '2025-01-01' });
  const usage = await quotaResourceService.saveUsage({ quotaItemId: quota.id, resourceId: 'mat', quantityPerUnit: 2, lossRate: 5, selectedPriceId: old.id });
  await resourcePriceService.save({ ...base, unitPrice: 100, priceDate: '2025-02-01' });
  const comparison = await quotaResourceService.compareUsage(usage.id);
  assert.deepEqual([comparison.usage.priceSnapshot.unitPrice, comparison.currentPrice.unitPrice, comparison.stale], [80,100,true]);
  const applied = await quotaResourceService.applyComposition(quota.id);
  assert.deepEqual([applied.priceTotal, applied.priceHistory.at(-1).kind], [168,'composition']);
  const copy = await quotaService.save({ name: '卷材副本' }, { copyFrom: quota.id });
  const [copied] = await quotaResourceUsageRepo.byQuota(copy.id);
  assert.notEqual(copied.id, usage.id);
  assert.deepEqual([copied.priceSnapshot, copied.quantityPerUnit, copied.calculatedCost], [usage.priceSnapshot,2,168]);
  await quotaResourceService.refreshUsageSnapshot(copied.id);
  assert.equal((await quotaResourceUsageRepo.findById(usage.id)).priceSnapshot.unitPrice, 80);
  await projectRepo.replaceAll([{ id: 'p', name: '池壁' }]);
  const line = await boqService.addFromQuota('p', quota.id, 1);
  await assert.rejects(quotaService.remove(quota.id), error => error.code === 'QUOTA_IN_USE');
  const driver = window.idbKeyval;
  const write = driver.set;
  driver.set = async (key, value) => {
    if (key.endsWith(':quota_items')) throw new Error('模拟定额写入失败');
    return write(key, value);
  };
  try {
    await assert.rejects(quotaService.remove(quota.id, { force: true }), { code: 'IMPORT_ROLLED_BACK' });
  } finally {
    driver.set = write;
  }
  assert.equal((await quotaService.get(quota.id)).priceTotal, 168);
  assert.equal((await quotaResourceUsageRepo.byQuota(quota.id)).length, 1);
  assert.equal((await projectBoqQuotaRelationRepo.byBoqLine(line.id))[0].referenceStatus, 'active');
  await quotaService.remove(quota.id, { force: true });
  assert.equal((await boqRepo.findById(line.id)).unitPrice, 168);
  assert.deepEqual(await quotaResourceUsageRepo.byQuota(quota.id), []);
  assert.deepEqual((await resourceService.usage('mat')).quotaItemIds, [copy.id]);
  // An older release could have left this valid snapshot without a quota owner.
  await quotaResourceUsageRepo.upsert({ ...usage, id: 'legacy-usage' });
  const adapter = { getStore: dbGetAll, setStore: dbSetAll };
  const zip = createRequire(import.meta.url)('../assets/vendor/fflate/fflate.cjs');
  const json = await createLegacyJsonBackup(adapter);
  const archive = await createZipBackup(adapter, {}, { zip });
  assert.equal(json.quota_resource_usages.find(row => row.id === 'legacy-usage').referenceStatus, 'detached_quota');
  for (const restore of [() => restoreLegacyJsonBackup(json, adapter), () => restoreZipBackup(archive, adapter, { zip })]) {
    await quotaResourceUsageRepo.replaceAll([]);
    await restore();
    assert.equal((await quotaResourceUsageRepo.findById(copied.id)).priceSnapshot.unitPrice, 100);
    assert.equal((await quotaResourceUsageRepo.findById('legacy-usage')).priceSnapshot.unitPrice, 80);
    assert.deepEqual((await resourceService.usage('mat')).quotaItemIds, [copy.id]);
  }
}

const regressionCases = {
  quotaExcelAndPriceTrace, quotaReplacementsAndLineReferences, quotaUnitAndCurrencyAcrossEntryPoints, bundleVariantsAndPriceOnlySync,
  bundleKeepsExplicitTotalWithoutParentQuantity, standardBoqExcelPreservesEverySnapshot, interruptedVersionRestoreKeepsWorkingDraft,
  caseLifecycleChangesCommitTogether, resourceCopiesAndBackups,
  costVersionsRestoreHistoricalInputsAndRecoverWorkingDraft, legacyVersionsOnlyCarryConfirmedLineCosts, costVersionBackupRetainsFeesWithNoCurrentRows,
  quoteDiffKeepsLineIdentityAcrossOrderingAndRestore, legacyCostRestoreRejectsReplacementsAndRecognizesBlankCodes,
  amountLineageAndVersions, quotaIdentitiesAndImpact, quotaEditionsAndRegions, strictImportedPricesAndCurrency, durableQuotaImportChoices,
  concurrentQuotaEdits, concurrentStandardBoqEdits, receiptsAndRecovery, rollbackAndUncertainty,
  ambiguousBundleKeepsExistingRelations, resourceTransactionFailure,
  bundleParentBoundaries, conflictingMaterialCode, preserveExistingLibraryLinks, explicitZeroProjectAmount,
  resourceTemplateFieldsAndPercentage, priceValidityPeriods, bareMaterialCsv, largeHeaderGrid,
};

export async function runImportWorkflowRegressions(names = Object.keys(regressionCases)) {
  const failures = [];
  for (const name of names) {
    if (!Object.hasOwn(regressionCases, name)) throw new Error(`Unknown import regression case: ${name}`);
    try {
      await withImportEnvironment(regressionCases[name]);
    } catch (cause) {
      failures.push(new Error(name, { cause }));
    }
  }
  if (failures.length) throw new AggregateError(failures, `${failures.length} import workflow regressions failed`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const names = process.argv.slice(2);
  await runImportWorkflowRegressions(names.length ? names : undefined);
  console.log('Import workflow regressions passed');
}
