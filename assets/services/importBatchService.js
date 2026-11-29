import { importWorkspace, listImportBatches, newImportBatchId, saveBatch, withImportLock } from '../data/importRepository.js?v=6.15';
import { getDataProfile, getStorageMode, mirrorImportStores } from '../data/storage.js?v=6.15';
import { dataEngineService } from './dataEngineService.js?v=6.15';

function changed(plan) {
  return Object.assign(new Error('目标资料已变化，请核对最新写入影响后再次确认'), { code: 'IMPORT_REVIEW_CHANGED', plan });
}

function resumableInput(preview) {
  return { targetType: preview.targetType, amountRule: preview.amountRule, counts: preview.counts,
    regions: (preview.regions || []).map(({ id, sheetName, headerStart, headerEnd, rowOffset }) => ({ id, sheetName, headerStart, headerEnd, rowOffset })),
    rows: preview.rows.map(({ id, regionId, sheetName, sourceRowNumber, sourceRowNumbers, data, issues, importable, baseImportable, resourceAction }) =>
      ({ id, regionId, sheetName, sourceRowNumber, sourceRowNumbers, data, issues, importable, baseImportable, resourceAction })) };
}

function failedReceipt(batch, cause) {
  const uncertain = String(cause.code || '').endsWith('PARTIAL_RECOVERY');
  const count = uncertain ? null : 0;
  const outcome = uncertain ? 'partial_recovery' : 'rolled_back';
  return { ...batch, outcome, warnings: [cause.message], phases: { business: outcome, index: 'none', folder: 'none' },
    counts: { ...batch.counts, added: count, updated: count, committed: count, notWritten: uncertain ? null : batch.counts.total },
    rows: batch.rows.map(row => {
      if (['invalid', 'conflict', 'error'].includes(row.status) || (row.status === 'skipped' && row.priceStatus !== 'created')) return row;
      return { ...row, attemptedStatus: row.status, attemptedPriceStatus: row.priceStatus, status: uncertain ? 'uncertain' : 'rolled_back',
        priceStatus: uncertain && row.priceStatus === 'created' ? 'uncertain' : 'none',
        issues: [...(row.issues || []), { severity: 'error', message: uncertain ? '该行可能已写入，请核对目标记录' : '本次写入已回滚' }] };
    }) };
}

export function commitBatch(planImport, preview, options = {}) {
  const profile = options.profile || getDataProfile();
  const batchId = options.batchId || newImportBatchId();
  return withImportLock(profile, async () => {
    // IndexedDB compare-and-set also coordinates tabs without the Web Locks API.
    for (let attempt = 0; ; attempt++) {
      const records = await listImportBatches(profile);
      const existing = records.find(item => item.id === batchId);
      if (existing && !['awaiting_write', 'rolled_back'].includes(existing.phases.business)) return existing;
      try {
        return await writeBusiness(planImport, preview, { ...existing?.options, ...options, profile, batchId }, records, existing);
      } catch (error) {
        if (error.code !== 'IMPORT_STORE_CHANGED' || attempt >= 3) throw error;
      }
    }
  });
}

async function writeBusiness(planImport, preview, options, records, previous) {
  if (options.profile !== getDataProfile()) throw new Error('资料库已切换，请在当前资料库重新预览');
  const plan = await planImport(preview, options);
  if (options.expectedSignature && options.expectedSignature !== plan.signature) throw changed(plan);
  if (!plan.report.counts.attempted) throw new Error('没有可导入的有效数据');
  const folder = await getStorageMode(options.profile) === 'folder';
  const optionsToSave = { profile: options.profile, batchId: options.batchId, projectId: options.projectId || '',
    sourceName: plan.report.sourceName, mode: plan.report.mode, updateExisting: options.updateExisting, choices: options.choices,
    expectedSignature: plan.signature };
  const batch = { ...plan.report, id: options.batchId, profile: options.profile, importedAt: previous?.importedAt || new Date().toISOString(),
    phases: { business: 'committed', index: preview.targetType === 'project_boq' ? 'pending' : 'none', folder: folder ? 'pending' : 'none' },
    mirrorStores: folder ? [...Object.keys(plan.workspace.changes), 'import_batches'] : [] };
  // Save the confirmed intent so that a closed tab can resume before the transaction started.
  const intent = { ...batch, retryInput: resumableInput(preview), options: optionsToSave, outcome: 'awaiting_write',
    phases: { business: 'awaiting_write', index: 'none', folder: 'none' } };
  if (!previous) {
    const waiting = { ...intent, counts: { ...intent.counts, committed: 0, added: 0, updated: 0, notWritten: intent.counts.total },
      rows: intent.rows.map(row => ({ ...row, attemptedStatus: row.status, attemptedPriceStatus: row.priceStatus, status: 'awaiting_write', priceStatus: 'none' })) };
    try {
      await saveBatch(waiting, records);
    } catch (error) {
      if (error.code === 'IMPORT_STORE_CHANGED') throw error;
      return recordFailure(intent, new Error('批次凭据保存失败，业务数据尚未写入', { cause: error }));
    }
    records = [waiting, ...records];
  }
  try {
    await saveBatch(batch, records, plan.workspace);
  } catch (error) {
    if (error.code === 'IMPORT_STORE_CHANGED') throw error;
    return recordFailure(intent, error);
  }
  return finishPhases(batch);
}

async function recordFailure(intent, cause) {
  const failed = failedReceipt(intent, cause);
  try { await saveBatch(failed, await listImportBatches(intent.profile)); }
  catch (receiptError) {
    failed.receiptSaved = false;
    failed.warnings.push(`批次状态未能保存：${receiptError.message}`);
  }
  return failed;
}

export function recoverBatch(planImport, id, phase, options = {}) {
  const profile = getDataProfile();
  return withImportLock(profile, async () => {
    const records = await listImportBatches(profile);
    const saved = records.find(item => item.id === id);
    if (!saved) throw new Error('当前资料库没有该批次');
    const batch = { ...saved, profile };
    if (phase === 'business' && ['awaiting_write', 'rolled_back'].includes(batch.phases.business)) {
      return writeBusiness(planImport, batch.retryInput, { ...batch.options, expectedSignature: options.expectedSignature ?? batch.options.expectedSignature, choices: options.choices ?? batch.options.choices, batchId: batch.id, profile }, records, batch);
    }
    if (batch.phases.business !== 'committed') return batch;
    return finishPhases(batch, phase);
  });
}

function refreshOutcome(batch) {
  const needsReview = batch.counts.notWritten || batch.counts.pending || batch.warnings.length
    || batch.phases.index === 'failed' || batch.phases.folder === 'failed';
  batch.outcome = needsReview ? 'success_with_warnings' : 'success';
}

async function recordPhaseError(batch) {
  refreshOutcome(batch);
  try { await saveBatch(batch, await listImportBatches(batch.profile)); }
  catch (error) { batch.warnings = [...batch.warnings, `恢复状态暂未保存，可从最近导入记录重试：${error.message}`]; }
}

async function finishPhases(input, phase) {
  let batch = structuredClone(input);
  if ((!phase || phase === 'index') && ['pending', 'failed'].includes(batch.phases.index)) {
    const workspace = importWorkspace(batch.profile);
    try {
      const writtenIds = new Set(batch.rows.filter(row => row.status === 'created').map(row => row.targetId));
      const lines = (await workspace.repos.boqRepo.byProject(batch.projectId)).filter(line => writtenIds.has(line.id));
      await dataEngineService.ingestBOQ(batch.projectId, { lines, sourceType: 'unified_table_import', sourceId: batch.id,
        batchId: batch.id, sourceName: batch.sourceName }, workspace.repos);
      batch.phases.index = 'done';
      delete batch.indexError;
      if (batch.phases.folder !== 'none') {
        batch.mirrorStores = [...new Set([...batch.mirrorStores, ...Object.keys(workspace.changes)])];
        batch.phases.folder = 'pending';
      }
      refreshOutcome(batch);
      await saveBatch(batch, await listImportBatches(batch.profile), workspace);
    } catch (error) {
      batch = { ...input, phases: { ...input.phases, index: 'failed' }, indexError: error.message };
      await recordPhaseError(batch);
    }
  }
  if ((!phase || phase === 'folder') && ['pending', 'failed'].includes(batch.phases.folder)) {
    const latest = await listImportBatches(batch.profile);
    const done = { ...batch, phases: { ...batch.phases, folder: 'done' } };
    delete done.folderError;
    refreshOutcome(done);
    try {
      await mirrorImportStores(batch.mirrorStores, batch.profile, [done, ...latest.filter(item => item.id !== done.id)], latest, phase === 'folder');
      batch = done;
    } catch (error) {
      batch.phases.folder = 'failed';
      batch.folderError = error.message;
      await recordPhaseError(batch);
    }
  }
  return batch;
}
