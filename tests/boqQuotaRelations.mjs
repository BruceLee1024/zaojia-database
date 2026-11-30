import assert from 'node:assert/strict';
import {
  boqLibraryQuotaRelationRepo, boqLibraryRepo, boqRepo, projectBoqQuotaRelationRepo, projectRepo, quotaRepo,
} from '../assets/data/repository.js?v=6.15';
import { calculateQuotaRelations, parseQuotaUnit } from '../assets/services/boqQuotaRelationService.js?v=6.15';
import { groupBundleRows, importBoqQuotaBundle } from '../assets/services/boqQuotaBundleImportService.js?v=6.15';
import { boqLibraryService } from '../assets/services/boqLibraryService.js?v=6.15';
import { boqService } from '../assets/services/boqService.js?v=6.15';
import { versionService } from '../assets/services/versionService.js?v=6.15';

export async function testBoqQuotaRelations() {
  const originalStorage = globalThis.localStorage;
  const originalWindow = globalThis.window;
  globalThis.localStorage = memoryStorage();
  delete globalThis.window;
  try {
    assert.deepEqual(parseQuotaUnit('10m²'), { unitBase: 10, normalizedUnit: 'm²' });
    assert.deepEqual(parseQuotaUnit('m³'), { unitBase: 1, normalizedUnit: 'm³' });

    const rows = screenshotRows();
    const grouped = groupBundleRows(rows);
    assert.equal(grouped.groups.length, 2);
    assert.equal(grouped.groups[0].children.length, 2);
    assert.equal(grouped.groups[1].children.length, 1);
    assert.equal(grouped.orphans.length, 0);

    await reset();
    const report = await importBoqQuotaBundle(rows, { sourceName: '截图结构测试' });
    assert.equal(report.added, 2);
    assert.equal(report.quotaAdded, 2, '相同定额编码在另一清单出现时应复用定额主数据');
    assert.equal(report.relationsAdded, 3);

    const libraries = await boqLibraryRepo.all();
    const quotas = await quotaRepo.all();
    const relations = await boqLibraryQuotaRelationRepo.all();
    assert.equal(libraries.length, 2);
    assert.equal(quotas.length, 2);
    assert.equal(relations.length, 3);

    const firstLibrary = libraries.find(item => item.code === '010904002017');
    const firstRelations = relations.filter(item => item.boqLibraryItemId === firstLibrary.id);
    assert.equal(firstRelations.length, 2);
    assert.equal(firstRelations.some(item => item.quotaSnapshot.priceTotal === -74.7), true, '负价调整定额必须保留为有效组成');
    const firstComposition = calculateQuotaRelations(firstRelations, 435.05);
    assert.equal(firstComposition.unitPrice, 20.76);
    assert.ok(Math.abs(firstComposition.breakdown.人工 - 2.751) < 1e-9, '清单库应按关联定额和套用量汇总人工组成');
    assert.ok(Math.abs(firstComposition.breakdown.材料 - 16.529) < 1e-9, '清单库应按关联定额和套用量汇总材料组成');

    const sharedQuota = quotas.find(item => item.code === '9-2-47');
    assert.equal(relations.filter(item => item.quotaItemId === sharedQuota.id).length, 2, '同一定额主数据应能被多条清单引用');

    await projectRepo.replaceAll([{ id: 'project-rel', name: '关系测试项目', totalCost: 0 }]);
    const projectLine = await boqLibraryService.applyToProject(firstLibrary.id, 'project-rel');
    assert.equal(projectLine.unitPrice, 20.76);
    assert.equal(projectLine.pricingMode, 'composition');
    assert.equal((await projectBoqQuotaRelationRepo.byBoqLine(projectLine.id)).length, 2);
    await testLegacyUnitsAndCopies();
    await testFixedQuotaTotal();
  } finally {
    globalThis.localStorage = originalStorage;
    globalThis.window = originalWindow;
  }
}

async function testFixedQuotaTotal() {
  await reset();
  const quota = { id: 'fixed', name: '整项检测', unit: '项', priceTotal: 10 };
  await quotaRepo.replaceAll([quota]);
  await projectRepo.replaceAll([{ id: 'p', name: '检测工程' }]);
  const library = await boqLibraryService.save({ name: '池壁检测', unit: 'm²', defaultQty: 3,
    quotaRelations: [{ quotaItemId: quota.id, quantityBasis: 'total', quantityValue: 1 }] });
  const line = await boqLibraryService.applyToProject(library.id, 'p');
  assert.deepEqual([line.unitPrice, line.amount], [3.33, 10]);
  const [link] = await projectBoqQuotaRelationRepo.byBoqLine(line.id);
  const tinyUnitPrice = calculateQuotaRelations([link], 10000);
  assert.deepEqual([tinyUnitPrice.unitPrice, tinyUnitPrice.lineAmount, tinyUnitPrice.priceStatus], [0, 10, 'available']);
  assert.equal(calculateQuotaRelations([{ ...link, quantityBasis: 'per_unit' }], .0001).unitPrice, 10);
  const revised = await boqService.update(line.id, { qty: 7, factor: 1.5 });
  assert.deepEqual([revised.unitPrice, revised.amount], [1.43, 15]);
  await boqService.batchAdjust('p', '全部', 2);
  assert.equal((await projectRepo.findById('p')).totalCost, 30);
  const version = await versionService.createFromCurrent('p');
  const restored = await versionService.restore(version.id);
  assert.equal(restored.totalCost, 30);
  const [restoredLine] = await boqRepo.byProject('p');
  assert.equal(restoredLine.boqLibraryItemId, library.id);
  assert.equal((await boqService.update(restoredLine.id, { qty: 13 })).amount, 30);
}

async function testLegacyUnitsAndCopies() {
  await reset();
  const quota = { id: 'scale', name: '池壁卷材', unit: '100m²', priceTotal: 1200 };
  await quotaRepo.replaceAll([quota]);
  await projectRepo.replaceAll([{ id: 'p', name: '水厂' }, { id: 'closed', name: '历史项目', status: 'archived' }]);
  await boqLibraryRepo.replaceAll([{ id: 'old', name: '池壁', unit: 'm²', defaultQty: 200, quotaItemIds: [quota.id] }]);
  const [listed] = await boqLibraryService.list();
  assert.equal(listed.referenceUnitPrice, 12);
  const applied = await boqLibraryService.applyToProject('old', 'p');
  assert.deepEqual([applied.unitPrice, applied.amount], [12, 2400]);
  const source = await boqLibraryService.save({ name: '分层铺设', unit: 'm²', defaultQty: 200,
    quotaRelations: [
      { quotaItemId: quota.id, quotaSnapshot: quota, quantityBasis: 'per_unit', quantityValue: .01 },
      { quotaItemId: quota.id, quotaSnapshot: { ...quota, priceTotal: 600 }, quantityBasis: 'total', quantityValue: 2 },
    ] });
  const copy = await boqLibraryService.copy(source.id);
  const nextCopy = await boqLibraryService.copy(source.id);
  assert.notEqual(nextCopy.name, copy.name);
  await boqLibraryService.save({ id: nextCopy.id, note: '第二份可独立编辑' });
  const { quotaRelations } = await boqLibraryService.get(copy.id);
  assert.deepEqual(quotaRelations.map(r => [r.quantityBasis, r.quantityValue, r.quotaSnapshot.priceTotal]), [['per_unit', .01, 1200], ['total', 2, 600]]);
  const originals = await boqLibraryQuotaRelationRepo.byBoqLibraryItem(source.id);
  assert.ok(quotaRelations.every(row => !originals.some(old => old.id === row.id)));
  await assert.rejects(boqLibraryService.applyToProject(copy.id, 'closed'), /只读|已收录/);
  const twice = await Promise.all([boqLibraryService.applyToProject(copy.id, 'p'), boqLibraryService.applyToProject(copy.id, 'p')]);
  assert.deepEqual(twice.map(row => row.amount), [3600, 3600]);
  assert.equal((await boqLibraryRepo.findById(copy.id)).referenceCount, 2);
  assert.equal((await projectRepo.findById('p')).totalCost, 9600);
  assert.equal((await boqRepo.byProject('closed')).length, 0);
  const unknown = await boqLibraryService.save({ name: '钢构', unit: 't', defaultQty: 2, quotaItemIds: [quota.id] });
  await assert.rejects(boqLibraryService.applyToProject(unknown.id, 'p'), /用量/);
  const [needsReview] = (await boqLibraryService.get(unknown.id)).quotaRelations;
  await boqLibraryService.save({ ...unknown, quotaRelations: [{ ...needsReview, quantityValue: 0.5, quantityStatus: 'confirmed', quantityOrigin: 'manual' }] });
  assert.equal((await boqLibraryService.applyToProject(unknown.id, 'p')).amount, 1200);
  const legacyLink = { ...originals[0], quantityValue: 1, quantityOrigin: undefined };
  await boqLibraryQuotaRelationRepo.upsert(legacyLink);
  await assert.rejects(boqLibraryService.applyToProject(source.id, 'p'), /用量待确认/);
  assert.equal(calculateQuotaRelations([{ ...originals[0], adjustmentFactor: 0 }], 200).amount, 0);
  await boqLibraryService.save({ id: copy.id, defaultQty: 0 });
  await assert.rejects(boqLibraryService.applyToProject(copy.id, 'p'), /工程量/);
}

function screenshotRows() {
  return [
    { layer: '清单', code: '010904002017', name: '楼（地）面涂膜防水', feature: '聚氨酯防水涂料', unit: 'm²', qty: 435.05, unitPrice: 20.76, amount: 9031.64, sourceRowNumber: 521 },
    { layer: '定额', code: '9-2-47', name: '聚氨酯防水涂膜 厚2mm 平面', feature: '定额标识：16jz', unit: '10m²', qty: 43.505, unitPrice: 282.29, amount: 12281.03, labor: 36.68, material: 225.89, machine: 0, management: 12.44, profit: 7.28, sourceRowNumber: 522 },
    { layer: '定额', code: '9-2-49', name: '聚氨酯防水涂膜 每增减0.5mm厚 平面（-1.00倍）', unit: '10m²', qty: 43.505, unitPrice: -74.7, amount: -3249.82, labor: -9.17, material: -60.6, management: -3.11, profit: -1.82, sourceRowNumber: 523 },
    { layer: '清单', code: '010904002099', name: '池壁涂膜防水', unit: 'm²', qty: 100, unitPrice: 28.23, amount: 2823, sourceRowNumber: 530 },
    { layer: '定额', code: '9-2-47', name: '聚氨酯防水涂膜 厚2mm 平面', unit: '10m²', qty: 10, unitPrice: 282.29, amount: 2822.9, sourceRowNumber: 531 },
  ];
}

async function reset() {
  await Promise.all([
    boqLibraryRepo.replaceAll([]), quotaRepo.replaceAll([]), boqLibraryQuotaRelationRepo.replaceAll([]),
    projectRepo.replaceAll([]), boqRepo.replaceAll([]), projectBoqQuotaRelationRepo.replaceAll([]),
  ]);
}

function memoryStorage() {
  const data = new Map();
  return {
    getItem: key => data.has(key) ? data.get(key) : null,
    setItem: (key, value) => data.set(key, String(value)),
    removeItem: key => data.delete(key),
    clear: () => data.clear(),
  };
}
