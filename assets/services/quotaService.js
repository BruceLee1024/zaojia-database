// 定额库服务
import { boqLibraryQuotaRelationRepo, quotaRepo, boqRepo, boqLibraryRepo, projectBoqQuotaRelationRepo, projectRepo, versionRepo } from '../data/repository.js?v=6.15';
import { parseExcel, detectRowKind, rowToQuotaItem } from '../data/excel.js?v=6.15';
import { uid } from '../utils/dom.js?v=6.15';
import { finiteAmount, quotaPriceStatus } from '../utils/costing.js?v=6.15';
import { lineMissingPrice, parseQuotaUnit, quotaPrice, quotaStatus, recordQuotaPrice } from '../utils/quotaPricing.js?v=6.15';
import { listImportBatches, transactRecords } from '../data/importRepository.js?v=6.15';
import { categoryGuess } from '../utils/stats.js?v=6.15';
import { normalizeQuotaBreakdown } from '../utils/quotaBreakdown.js?v=6.15';
import { normalizeSpecialty } from '../utils/specialty.js?v=6.15';
import { mergeQuotaEdit } from '../utils/quotaEditing.js?v=6.15';
import { getDataProfile } from '../data/storage.js?v=6.15';

import { quotaIdentity, quotaMatchesQualifiers, quotaImportCurrency, indexIdentities, resolveImportMatch, importMatchOption, importFieldChanges } from './importIdentity.js?v=6.15';

export const quotaService = {
  /** 列出所有定额，支持分类/关键字过滤 */
  async list(filters = {}) {
    const [items, refs] = await Promise.all([quotaRepo.all(), readReferences()]);
    const rows = items.map(item => ({
      ...item, priceTotal: quotaPrice(item), priceStatus: quotaStatus(item),
      libraryUsageCount: refs.library.get(item.id)?.size || 0,
      projectUsageCount: refs.project.get(item.id)?.size || 0,
    }));
    return filterQuotaRows(rows, filters);
  },

  /** 取得所有分类 */
  async categories() {
    const items = await quotaRepo.all();
    return [...new Set(items.map(i => i.category || '未分类'))].sort();
  },

  async specialties() {
    const items = await quotaRepo.all();
    return [...new Set(items.map(i => normalizeSpecialty(i.specialty)).filter(Boolean))].sort();
  },

  async units() {
    const items = await quotaRepo.all();
    return [...new Set(items.map(i => i.unit).filter(Boolean))].sort();
  },

  /** 拿到一条 */
  async get(id) { return await quotaRepo.findById(id); },

  /** 创建/更新 */
  async save(data, { copyFrom = '', reason = '', editBase, profile } = {}) {
    return transactRecords(async repos => {
      if (profile && profile !== getDataProfile()) throw new Error('资料库已切换，请重新打开定额');
      const old = data.id ? await repos.quotaRepo.findById(data.id) : null;
      if (data.id && !old) throw new Error('定额已删除，请重新打开定额库');
      const source = copyFrom ? await repos.quotaRepo.findById(copyFrom) : null;
      if (copyFrom && !source) throw new Error('原定额已删除，无法复制');
      const fields = old && editBase ? mergeQuotaEdit(editBase, data, old) : data;
      if (old && !Object.keys(fields).length) return old;
      const item = { ...(old || source), ...fields, id: old?.id || uid(), updatedAt: new Date().toISOString() };
      if (copyFrom) { delete item.priceHistory; item.copiedFromQuotaId = copyFrom; }
      Object.assign(item, parseQuotaUnit(item.unit));
      if (!item.unitBase) throw new Error('计价基数必须大于零');
      item.breakdown = normalizeQuotaBreakdown(item.breakdown);
      if ('priceTotal' in fields) {
        item.priceStatus = quotaPriceStatus(fields.priceTotal, finiteAmount(fields.priceTotal) !== null);
        item.priceTotal = finiteAmount(fields.priceTotal) ?? 0;
      } else {
        item.priceStatus = quotaStatus(item);
        item.priceTotal = quotaPrice(item);
      }
      item.priceMissing = item.priceStatus === 'missing';
      recordQuotaPrice(old, item, { kind: copyFrom ? 'copy' : 'manual', reason });
      await repos.quotaRepo.upsert(item);
      if (source) {
        const rows = await repos.quotaResourceUsageRepo.all();
        const copies = rows.filter(row => row.quotaItemId === source.id).map(row => ({ ...row, id: uid(), quotaItemId: item.id }));
        if (copies.length) await repos.quotaResourceUsageRepo.replaceAll([...rows, ...copies]);
      }
      return item;
    });
  },

  async usage(id) {
    return describeUsage(id, await readReferences());
  },

  async trace(id) {
    const [refs, projects, versions, batches] = await Promise.all([readReferences(), projectRepo.all(), versionRepo.all(), listImportBatches()]);
    const projectById = new Map(projects.map(row => [row.id, row]));
    const linkedIds = refs.project.get(id) || new Set();
    const byLine = new Map();
    for (const relation of refs.projectRelations) {
      if (relation.quotaItemId !== id) continue;
      const group = byLine.get(relation.projectBoqLineId) || [];
      group.push(relation);
      byLine.set(relation.projectBoqLineId, group);
    }
    const traceLine = (line, projectId, relations) => ({
      id: line.id, name: line.name, unitPrice: finiteAmount(line.unitPrice), unit: line.unit,
      status: lineMissingPrice(line) ? 'missing' : '', projectId, projectName: projectById.get(projectId)?.name || projectId, currency: projectById.get(projectId)?.currency || 'CNY',
      snapshots: relations.filter(r => r.quotaItemId === id && r.quotaSnapshot).map(r => r.quotaSnapshot),
    });
    return {
      projects: refs.lines.filter(line => linkedIds.has(line.id)).map(line => traceLine(line, line.projectId, byLine.get(line.id) || [])),
      versions: versions.flatMap(v => (v.lines || [])
        .filter(line => line.quotaItemId === id || line.quotaRelations?.some(r => r.quotaItemId === id))
        .map(line => ({ ...traceLine(line, v.projectId, line.quotaRelations || []), currency: v.currency || projectById.get(v.projectId)?.currency || 'CNY', versionId: v.id, versionName: v.name }))),
      imports: batches.filter(b => ['quota','boq_quota_bundle'].includes(b.targetType)).flatMap(b =>
        (b.rows || []).filter(r => r.targetId === id && ['created','updated'].includes(r.status) && r.quotaAction !== 'reused')
          .map(r => ({ name: b.sourceName, sheet: r.sheetName, row: r.sourceRowNumber, batchId: b.id }))),
    };
  },

  async remove(id, { force = false } = {}) {
    return transactRecords(async repos => {
      const refs = await readReferences(repos);
      const usage = describeUsage(id, refs);
      if (usage.total && !force) throw Object.assign(new Error('定额仍被项目清单或清单库引用'), { code: 'QUOTA_IN_USE', usage });
      const broken = { quotaReferenceStatus: 'missing', quotaReferenceNote: '关联定额已删除，请重新匹配或确认保留当前项目单价。' };
      if (usage.total) {
        await repos.boqRepo.replaceAll(refs.lines.map(row => row.quotaItemId === id ? { ...row, ...broken } : row));
        await repos.boqLibraryRepo.replaceAll(refs.libraries.map(item => item.quotaItemIds?.includes(id)
          ? { ...item, quotaItemIds: item.quotaItemIds.filter(q => q !== id), quotaReferenceStatus: 'missing' } : item));
        for (const [repo, rows] of [[repos.boqLibraryQuotaRelationRepo, refs.libraryRelations], [repos.projectBoqQuotaRelationRepo, refs.projectRelations]]) {
          await repo.replaceAll(rows.map(row => row.quotaItemId === id ? { ...row, referenceStatus: 'missing' } : row));
        }
      }
      const usages = await repos.quotaResourceUsageRepo.all();
      if (usages.some(row => row.quotaItemId === id)) await repos.quotaResourceUsageRepo.replaceAll(usages.filter(row => row.quotaItemId !== id));
      await repos.quotaRepo.replaceAll((await repos.quotaRepo.all()).filter(row => row.id !== id));
      return usage;
    });
  },

  /** 从 Excel 导入（定额库格式） */
  async importFromExcel(file) {
    const rows = await parseExcel(file);
    const normalizedRows = rows.map(row => detectRowKind(row) === 'quota' ? rowToQuotaItem(row) : null);
    return this.importRows(normalizedRows, { sourceRows: rows, sourceName: file.name });
  },

  /** 导入已经统一引擎标准化的定额行。 */
  async importRows(inputRows = [], { sourceRows = null, updateExisting = true, choices = {}, sourceName = '表格导入', batchId = '', repos = { quotaRepo } } = {}) {
    const items = (await repos.quotaRepo.all()).map(item => ({ ...item }));
    const byIdentity = indexIdentities(items, quotaIdentity);
    const result = {
      rows: [], total: inputRows.length,
      success: 0,
      failed: 0,
      missingPrice: 0,
      added: 0,
      updated: 0,
      skipped: 0,
      warnings: [],
    };

    if (!inputRows.length) {
      result.warnings.push('文件为空或第一个工作表没有可读取的数据。');
      return result;
    }

    const inputs = inputRows.map((input, index) => {
      const original = sourceRows?.[index];
      const kind = original ? detectRowKind(original) : input ? 'quota' : 'unknown';
      const item = kind === 'quota' ? original ? rowToQuotaItem(original) : input : null;
      const identity = item && quotaIdentity(item);
      const match = item && resolveImportMatch((byIdentity.get(identity) || []).filter(target => quotaMatchesQualifiers(target, item)), choices[input?.rowId]);
      return { input, original, kind, item, identity, match };
    });
    const matchedTargets = indexIdentities(inputs.filter(({ item, match }) => item?.name && !item.invalidPrice
      && !item.invalidCurrency && match?.existing), entry => entry.match.existing.id);
    inputs.forEach(({ input, original, kind, item, identity, match: preflight }, idx) => {
      if (kind === 'boq') {
        result.skipped++;
        result.rows.push({ index: idx, status: 'skipped', issues: [{ severity: 'warning', message: '工程量清单行' }] });
        result.warnings.push(`第 ${idx + 2} 行是工程量清单格式，已跳过。`);
        return;
      }
      if (kind === 'unknown') {
        result.failed++;
        result.rows.push({ index: idx, status: 'error', issues: [{ severity: 'error', message: '无法识别表头或清单名称' }] });
        result.warnings.push(`第 ${idx + 2} 行无法识别表头或缺少清单名称。`);
        return;
      }
      if (!item.name) {
        result.failed++;
        result.rows.push({ index: idx, status: 'error', issues: [{ severity: 'error', message: '缺少清单名称' }] });
        result.warnings.push(`第 ${idx + 2} 行缺少清单名称，未导入。`);
        return;
      }
      if (item.invalidPrice) {
        result.failed++;
        result.rows.push({ index: idx, status: 'error', issues: [{ severity: 'error', message: '综合单价须为单个数值，请核对原表' }] });
        return;
      }
      const specialty = normalizeSpecialty(item.specialty);
      const currency = quotaImportCurrency(item.currency);
      if (!currency || item.invalidCurrency) {
        result.failed++;
        result.rows.push({ index: idx, status: 'error', issues: [{ severity: 'error', message: '无法识别定额币种' }] });
        return;
      }
      const variants = byIdentity.get(identity) || [];
      const match = preflight?.status || preflight?.existing ? preflight
        : resolveImportMatch(variants.filter(target => quotaMatchesQualifiers(target, item)), choices[input?.rowId]);
      if (match.status) {
        result[match.status === 'conflict' ? 'failed' : 'skipped']++;
        result.rows.push({ index: idx, ...match, issues: [{ severity: match.status === 'conflict' ? 'error' : 'warning', message: match.message }] });
        return;
      }
      const exist = match.existing;
      if (exist && updateExisting && matchedTargets.get(exist.id)?.length > 1) {
        result.failed++;
        result.rows.push({ index: idx, status: 'conflict', targetId: exist.id,
          alternatives: match.alternatives || [importMatchOption(exist)],
          issues: [{ code: 'quota_duplicate_target', severity: 'error', message: '同批多行会更新这一条定额，请跳过其余行或修正原表身份字段' }] });
        return;
      }
      if (exist && !updateExisting) {
        result.skipped++;
        result.rows.push({ index: idx, status: 'skipped', targetId: exist.id, alternatives: match.alternatives, issues: [{ severity: 'warning', message: '已关闭更新已有定额' }] });
        result.warnings.push(`第 ${idx + 2} 行与已有定额“${exist.name}”身份相同，未覆盖。`);
        return;
      }
      const obj = {
        ...exist, name: item.name, specialty, currency, id: exist?.id || uid(),
        unit: item.unit || exist?.unit || '', category: (original && !original['分类'] ? '' : item.category) || exist?.category || categoryGuess(item.name),
        tags: item.tags ?? exist?.tags ?? [], useBreakdown: item.useBreakdown ?? exist?.useBreakdown ?? false,
        breakdown: normalizeQuotaBreakdown({ ...exist?.breakdown, ...item.breakdown }),
        updatedAt: new Date().toISOString(),
      };
      for (const field of ['code','feature','work','rule','source','edition','applicableRegion','priceNote','breakdownOrigin']) {
        if (item[field] !== undefined && item[field] !== '') obj[field] = item[field];
      }
      const provided = item.priceProvided ?? (finiteAmount(item.priceTotal) !== null && (Number(item.priceTotal) !== 0 || !item.priceMissing));
      obj.priceTotal = provided ? Number(item.priceTotal) : exist ? quotaPrice(exist) : 0;
      obj.priceStatus = provided ? quotaPriceStatus(obj.priceTotal) : exist ? quotaStatus(exist) : 'missing';
      obj.priceMissing = obj.priceStatus === 'missing';
      if (obj.priceMissing) result.missingPrice++;
      Object.assign(obj, parseQuotaUnit(obj.unit));
      obj.lastImport = { sourceName, sheetName: input?.sheetName || '', rowNumber: input?.sourceRowNumber ?? idx + 2, batchId };
      recordQuotaPrice(exist, obj, { kind: 'import', ...obj.lastImport, reason: item.priceNote || '' });
      result.rows.push({ index: idx, status: exist ? 'updated' : 'created', targetId: obj.id, alternatives: match.alternatives, changes: importFieldChanges(exist, obj) });
      if (exist) { Object.assign(exist, obj); result.updated++; }
      else { items.push(obj); variants.push(obj); byIdentity.set(identity, variants); result.added++; }
      result.success++;
    });
    if (result.success) await repos.quotaRepo.replaceAll(items);
    if (result.missingPrice) {
      result.warnings.push(`${result.missingPrice} 条定额缺少综合单价，待补价。`);
    }
    return result;
  },
};

export function filterQuotaRows(rows, { keyword = '', category = '', specialty = '', unit = '', priceStatus = '' } = {}) {
  const kw = keyword.toLowerCase();
  return rows.filter(it => {
    if (category && (it.category || '未分类') !== category) return false;
    if (specialty && normalizeSpecialty(it.specialty) !== specialty) return false;
    if (unit && (it.unit || '') !== unit) return false;
    if (priceStatus === 'priced' && it.priceStatus === 'missing') return false;
    if (priceStatus && priceStatus !== 'priced' && priceStatus !== it.priceStatus) return false;
    if (!kw) return true;
    const blob = [it.code, it.specialty, it.name, it.feature, it.applicableRegion, it.edition, it.currency, ...(it.tags || [])].join(' ').toLowerCase();
    return blob.includes(kw);
  });
}

async function readReferences(repos = { boqRepo, boqLibraryRepo, projectBoqQuotaRelationRepo, boqLibraryQuotaRelationRepo }) {
  const [lines, libraries, projectRelations, libraryRelations] = await Promise.all([
    repos.boqRepo.all(), repos.boqLibraryRepo.all(), repos.projectBoqQuotaRelationRepo.all(), repos.boqLibraryQuotaRelationRepo.all(),
  ]);
  const project = new Map(), library = new Map();
  function add(map, quotaId, ownerId) {
    if (!quotaId || !ownerId) return;
    if (!map.has(quotaId)) map.set(quotaId, new Set());
    map.get(quotaId).add(ownerId);
  }
  for (const row of lines) add(project, row.quotaItemId, row.id);
  for (const row of projectRelations) add(project, row.quotaItemId, row.projectBoqLineId);
  for (const row of libraries) for (const q of row.quotaItemIds || []) add(library, q, row.id);
  for (const row of libraryRelations) add(library, row.quotaItemId, row.boqLibraryItemId);
  return { project, library, lines, libraries, projectRelations, libraryRelations };
}

function describeUsage(id, refs) {
  const lines = refs.project.get(id) || new Set();
  const libraryItemIds = [...(refs.library.get(id) || [])];
  const relations = refs.projectRelations.filter(row => row.quotaItemId === id);
  return { projectLineCount: lines.size, libraryItemIds, libraryItemCount: libraryItemIds.length,
    projectIds: [...new Set([...refs.lines.filter(row => lines.has(row.id)), ...relations].map(row => row.projectId).filter(Boolean))],
    relationCount: relations.length + refs.libraryRelations.filter(row => row.quotaItemId === id).length,
    total: lines.size + libraryItemIds.length };
}
