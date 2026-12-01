import { boqLibraryQuotaRelationRepo, boqLibraryRepo, quotaRepo } from '../data/repository.js?v=6.15';
import { uid } from '../utils/dom.js?v=6.15';
import { categoryGuess } from '../utils/stats.js?v=6.15';
import { quotaPrice, quotaStatus, quotaUnitsPerLineUnit, recordQuotaPrice } from '../utils/quotaPricing.js?v=6.15';
import { normalizeQuotaBreakdown, QUOTA_COST_FIELDS } from '../utils/quotaBreakdown.js?v=6.15';
import { finiteAmount, quotaPriceStatus } from '../utils/costing.js?v=6.15';
import { normalizeLibraryItem } from './boqLibraryService.js?v=6.15&build=20261127r1';
import { normalizeQuotaRelation, parseQuotaUnit, quotaSnapshot } from './boqQuotaRelationService.js?v=6.15';

import { quotaIdentity, quotaMatchesQualifiers, quotaImportCurrency, libraryIdentity, resolveImportMatch, importFieldChanges } from './importIdentity.js?v=6.15';

export function normalizeBundleLayer(value = '') {
  const text = String(value || '').replace(/[\s　]/g, '').toLowerCase();
  if (['清单', '工程量清单', '清单项'].includes(text)) return 'boq';
  if (['定额', '定额项', '定额子目'].includes(text)) return 'quota';
  return 'structure';
}

export function groupBundleRows(rows = []) {
  const groups = [];
  const orphans = [];
  let current = null;
  let previous = null;
  rows.forEach(row => {
    if (previous?.sheetName !== row.sheetName || previous?.regionId !== row.regionId) current = null;
    previous = row;
    const kind = normalizeBundleLayer(row.layer);
    if (kind === 'boq') {
      current = row.importable === false ? null : { parent: row, children: [] };
      if (current) groups.push(current);
    } else if (kind === 'quota') {
      if (row.importable !== false) {
        if (current) current.children.push(row);
        else orphans.push(row);
      } else if (current) current.hasInvalidChild = true;
    } else {
      current = null;
    }
  });
  return { groups, orphans };
}

export async function importBoqQuotaBundle(rows = [], { sourceName = '组合表格导入', updateQuotaPrices = false, batchId = '', choices = {}, repos = { boqLibraryRepo, quotaRepo, boqLibraryQuotaRelationRepo } } = {}) {
  const grouped = groupBundleRows(rows);
  if (grouped.orphans.length) throw new Error(`${grouped.orphans.length} 条定额上方没有可关联的清单`);
  if (!grouped.groups.length) throw new Error('没有识别到“层级=清单”的数据行');

  const [originalLibraries, originalQuotas, originalRelations] = await Promise.all([
    repos.boqLibraryRepo.all(), repos.quotaRepo.all(), repos.boqLibraryQuotaRelationRepo.all(),
  ]);
  const libraries = structuredClone(originalLibraries);
  const quotas = structuredClone(originalQuotas);
  let relations = structuredClone(originalRelations);
  const rowIndex = new Map(rows.filter(row => row.importable !== false).map((row, index) => [row, index]));
  const result = { rows: [], total: rows.filter(row => row.importable !== false).length, success: 0, added: 0, updated: 0, skipped: 0, failed: 0, relationsAdded: 0, quotaAdded: 0, quotaUpdated: 0, warnings: [] };

  try {
    grouped.groups.forEach(group => {
      const raw = group.parent;
      const candidate = normalizeLibraryItem({
        code: raw.code, name: raw.name, feature: raw.feature, unit: raw.unit, defaultQty: raw.qty,
        source: sourceName, sourceUnitPrice: raw.unitPrice, sourceAmount: raw.amount,
      });
      const parent = resolveImportMatch(libraries.filter(item => libraryIdentity(item) === libraryIdentity(candidate)), choices[raw.id]);
      const children = group.children.map(child => resolveImportMatch(bundleQuotaMatches(quotas, child), choices[child.id]));
      const matches = [parent, ...children];
      if (group.hasInvalidChild || matches.some(match => match.status)) {
        [raw, ...group.children].forEach((row, index) => {
          const match = matches[index];
          const status = match.status || 'skipped';
          result[status === 'conflict' ? 'failed' : 'skipped']++;
          result.rows.push({ index: rowIndex.get(row), status, alternatives: match.alternatives, matchChoice: match.matchChoice, targetId: match.existing?.id,
            issues: [{ severity: status === 'conflict' ? 'error' : 'warning', message: match.message || (group.hasInvalidChild ? '同组定额有无效行，保留原套用关系' : '同组记录未确认，保留原套用关系') }] });
        });
        return;
      }
      let library = parent.existing;
      const existing = Boolean(library);
      let changes = [];
      if (library) {
        const { id, createdAt, status, referenceCount, lastReferencedAt, lastReferencedProjectName, quotaItemIds } = library;
        const revised = { ...candidate, id, createdAt, status, referenceCount, lastReferencedAt, lastReferencedProjectName, quotaItemIds };
        changes = importFieldChanges(library, revised);
        Object.assign(library, revised);
        result.updated++;
      } else {
        library = { ...candidate, id: uid() };
        libraries.push(library);
        result.added++;
      }

      const replacedRelations = relations.filter(item => item.boqLibraryItemId === library.id);
      result.rows.push({ index: rowIndex.get(raw), status: existing ? 'updated' : 'created', targetType: 'boq_library', targetId: library.id,
        changes, alternatives: parent.alternatives, oldRelations: replacedRelations.map(item => ({ id: item.id, name: item.quotaSnapshot?.name || item.quotaItemId, quantity: item.quantityValue })),
        children: group.children.map(child => child.sourceRowNumber) });
      const nextRelations = group.children.map((child, index) => {
        const match = children[index].existing ? children[index] : resolveImportMatch(bundleQuotaMatches(quotas, child), choices[child.id]);
        if (match.status) throw new Error(`第 ${child.sourceRowNumber} 行同时匹配多条定额，请补全编码、地区或版本`);
        let quota = match.existing;
        const sourceNameAndRow = { sourceName, batchId, sheetName: child.sheetName || '', rowNumber: child.sourceRowNumber || 0 };
        const oldPrice = quota ? quotaPrice(quota) : null;
        const provided = child.unitPriceProvided ?? (finiteAmount(child.unitPrice) !== null);
        const price = provided ? Number(child.unitPrice) : oldPrice ?? 0;
        const status = provided ? quotaPriceStatus(price) : quota ? quotaStatus(quota) : 'missing';
        const sourceParts = child.breakdown ?? Object.fromEntries(Object.entries(QUOTA_COST_FIELDS)
          .filter(([key]) => finiteAmount(child[key]) !== null).map(([key, label]) => [label, Number(child[key])]));
        const breakdown = normalizeQuotaBreakdown({ ...quota?.breakdown, ...sourceParts });
        const quotaAction = !quota ? 'created' : updateQuotaPrices ? 'updated' : 'reused';
        let changes = [];
        const sameCodeVariant = !quota && child.code && quotas.some(q => sameCode(q.code, child.code));
        if (sameCodeVariant) result.warnings.push(`${child.code} 的定额依据、规格或计价单位不同，将单独建项（第 ${child.sourceRowNumber} 行）。`);
        if (!quota || updateQuotaPrices) {
          const old = quota;
          quota = { ...old, id: old?.id || uid(), name: child.name, code: child.code || old?.code || '',
            category: old?.category || categoryGuess(child.name), specialty: child.specialty || old?.specialty || '',
            feature: child.feature || old?.feature || '', unit: child.unit, ...parseQuotaUnit(child.unit),
            applicableRegion: child.applicableRegion || old?.applicableRegion || '', edition: child.edition || old?.edition || '',
            currency: quotaImportCurrency(child.currency),
            priceTotal: price, priceStatus: status, priceMissing: status === 'missing', breakdown,
            useBreakdown: old?.useBreakdown ?? Object.keys(sourceParts).length > 0, tags: old?.tags || [],
            lastImport: sourceNameAndRow, updatedAt: new Date().toISOString() };
          recordQuotaPrice(old, quota, { kind: 'import', ...sourceNameAndRow });
          changes = importFieldChanges(old, quota);
          if (old) { Object.assign(old, quota); result.quotaUpdated++; }
          else { quotas.push(quota); result.quotaAdded++; }
        } else if (provided && oldPrice !== price) {
          result.warnings.push(`${child.code || child.name} 的来源单价与库价不同，本次套用使用来源价。`);
        }
        const parentQty = Number(raw.qty || 0);
        const childQty = finiteAmount(child.qty);
        const ratio = quotaUnitsPerLineUnit(raw.unit, child.unit);
        const suppliedQty = childQty !== null && (child.qtyProvided ?? true);
        const useTotal = suppliedQty && !(parentQty > 0);
        const quantityValue = suppliedQty ? (useTotal ? childQty : childQty / parentQty) : ratio ?? 0;
        const snapshot = quotaSnapshot(quota, { unit: child.unit, priceTotal: price, priceProvided: status !== 'missing', breakdown,
          ...(provided ? { lastImport: sourceNameAndRow } : {}) });
        const relation = normalizeQuotaRelation({
          quotaItemId: quota.id, quantityBasis: useTotal ? 'total' : 'per_unit', quantityValue, adjustmentFactor: 1,
          quantityOrigin: suppliedQty ? 'source' : 'unit',
          quantityStatus: suppliedQty || ratio !== null ? 'confirmed' : 'needs_review',
          quotaSnapshot: snapshot, sourceQty: suppliedQty ? childQty : null, sourceUnitPrice: provided ? price : null, sourceAmount: child.amount,
          source: { ...sourceNameAndRow, parentRowNumber: raw.sourceRowNumber || 0, relationMethod: 'explicit_level', confidence: 'high' },
        }, { ownerId: library.id, order: index });
        result.rows.push({ index: rowIndex.get(child), status: 'created', alternatives: children[index].alternatives, quotaAction, oldPrice, newPrice: quota.priceTotal,
          changes, basis: { unit: snapshot.unit, feature: snapshot.feature, applicableRegion: snapshot.applicableRegion, edition: snapshot.edition, currency: snapshot.currency, price, priceStatus: status, breakdown },
          issues: [
            ...(sameCodeVariant ? [{ severity: 'warning', message: '同编码的定额依据、规格或计价单位不同，本行单独建项' }] : []),
            ...(useTotal ? [{ severity: 'warning', message: '父清单未提供正工程量，已保留子项总套用量。填写清单工程量后可查看分摊单价' }] : []),
          ],
          targetType: 'quota', targetId: quota.id, relationId: relation.id, parentRowNumber: raw.sourceRowNumber });
        return relation;
      });
      relations = [...relations.filter(item => item.boqLibraryItemId !== library.id), ...nextRelations];
      library.quotaItemIds = [...new Set(nextRelations.map(item => item.quotaItemId))];
      result.relationsAdded += nextRelations.length;
      result.success += 1 + group.children.length;
    });
    if (result.quotaAdded || result.quotaUpdated) await repos.quotaRepo.replaceAll(quotas);
    if (result.success) {
      await repos.boqLibraryRepo.replaceAll(libraries);
      await repos.boqLibraryQuotaRelationRepo.replaceAll(relations);
    }
    return result;
  } catch (error) {
    const rollback = await Promise.allSettled([
      repos.quotaRepo.replaceAll(originalQuotas), repos.boqLibraryRepo.replaceAll(originalLibraries), repos.boqLibraryQuotaRelationRepo.replaceAll(originalRelations),
    ]);
    if (rollback.some(item => item.status === 'rejected')) throw Object.assign(new Error('组合表写入失败，原数据未能完全恢复', { cause: error }), { code: 'BUNDLE_IMPORT_PARTIAL_RECOVERY' });
    throw error;
  }
}

function bundleQuotaMatches(quotas, child) {
  return quotas.filter(item => {
    if (!quotaMatchesQualifiers(item, child)) return false;
    const source = { ...child, specialty: child.specialty || item.specialty,
      feature: child.feature || (child.code ? item.feature : '') };
    return quotaIdentity(item) === quotaIdentity(source);
  });
}

function sameCode(a, b) {
  return String(a || '').trim().normalize('NFKC').toLowerCase() === String(b || '').trim().normalize('NFKC').toLowerCase();
}
