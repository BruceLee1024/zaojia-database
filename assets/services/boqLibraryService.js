// 独立清单库：标准清单条目维护与套用到项目
import { boqLibraryQuotaRelationRepo, boqLibraryRepo, quotaRepo } from '../data/repository.js?v=6.15';
import { parseExcel, rowToBoqLibraryItem } from '../data/excel.js?v=6.15&build=20261127r1';
import { finiteAmount } from '../utils/costing.js?v=6.15';
import { transactRecords } from '../data/importRepository.js?v=6.15';
import { assertProjectEditable } from './projectLockService.js?v=6.15';
import { uid } from '../utils/dom.js?v=6.15';
import { groupForLine, recomputeProjectCost } from './boqService.js?v=6.15';
import { boqQuotaRelationService, calculateQuotaRelations, normalizeQuotaRelation, defaultQuotaLink, libraryQuotaLinks, loadLibraryLinks, storeLibraryLinks, storeProjectLinks } from './boqQuotaRelationService.js?v=6.15';
import { normalizeCurrency } from '../utils/currency.js?v=6.15';

import { indexIdentities, libraryIdentity, resolveImportMatch, importFieldChanges } from './importIdentity.js?v=6.15';

const now = () => new Date().toISOString();
const clean = value => String(value ?? '').trim();

export function normalizeLibraryItem(item = {}, { preserveCreatedAt = false } = {}) {
  const quotaItemIds = Array.isArray(item.quotaItemIds)
    ? item.quotaItemIds.filter(Boolean)
    : clean(item.quotaItemIds).split(/[，,;；\s]+/).filter(Boolean);
  return {
    ...item,
    code: clean(item.code), name: clean(item.name), feature: clean(item.feature), unit: clean(item.unit),
    major: clean(item.major), scope: clean(item.scope), structureGroup: clean(item.structureGroup),
    source: clean(item.source) || '自建', version: clean(item.version) || 'v1.0', note: clean(item.note),
    defaultQty: Number(item.defaultQty) || 0,
    quotaItemIds: [...new Set(quotaItemIds)],
    status: item.status === 'inactive' ? 'inactive' : 'active',
    referenceCount: Number(item.referenceCount) || 0,
    lastReferencedAt: item.lastReferencedAt || '', lastReferencedProjectName: item.lastReferencedProjectName || '',
    createdAt: preserveCreatedAt ? item.createdAt || now() : item.createdAt || now(),
    updatedAt: now(),
  };
}

export function findDuplicateLibraryItem(items = [], candidate = {}, excludeId = '') {
  const code = clean(candidate.code);
  if (code) return items.find(item => item.id !== excludeId && clean(item.code) === code) || null;
  const key = [candidate.name, candidate.feature, candidate.unit].map(clean).join('|');
  return items.find(item => item.id !== excludeId && [item.name, item.feature, item.unit].map(clean).join('|') === key) || null;
}

export const boqLibraryService = {
  async list(filters = {}) {
    const { keyword = '', major = '', code = '', unit = '', scope = '', status = '' } = filters;
    const kw = clean(keyword).toLowerCase();
    const [libraryItems, allRelations] = await Promise.all([boqLibraryRepo.all(), boqLibraryQuotaRelationRepo.all()]);
    const relationMap = new Map();
    allRelations.forEach(relation => {
      const rows = relationMap.get(relation.boqLibraryItemId) || [];
      rows.push(relation);
      relationMap.set(relation.boqLibraryItemId, rows);
    });
    const needsQuotas = libraryItems.some(item => item.quotaItemIds?.length && !relationMap.has(item.id));
    const quotasById = new Map((needsQuotas ? await quotaRepo.all() : []).map(q => [q.id, q]));
    return libraryItems.map(item => {
      const quotaRelations = libraryQuotaLinks(item, relationMap.get(item.id) || [], quotasById);
      const relationIds = quotaRelations.map(relation => relation.quotaItemId).filter(Boolean);
      const quotaItemIds = relationIds.length ? [...new Set(relationIds)] : (item.quotaItemIds || []);
      const composition = calculateQuotaRelations(quotaRelations, item.defaultQty);
      return { ...item, quotaItemIds, quotaRelations, quotaCount: quotaRelations.length || quotaItemIds.length, referenceCurrency: composition.currency, referencePriceStatus: composition.priceStatus, referenceUnitPrice: composition.unitPrice, referenceBreakdown: composition.breakdown };
    }).filter(item => {
      if (major && item.major !== major) return false;
      if (code && !clean(item.code).includes(code)) return false;
      if (unit && item.unit !== unit) return false;
      if (scope && item.scope !== scope) return false;
      if (status && item.status !== status) return false;
      return !kw || [item.code, item.name, item.feature, item.major, item.scope].join(' ').toLowerCase().includes(kw);
    }).sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
  },
  async get(id) {
    const item = await boqLibraryRepo.findById(id);
    if (!item) return null;
    const quotaRelations = await boqQuotaRelationService.libraryRelations(id);
    const composition = calculateQuotaRelations(quotaRelations, item.defaultQty);
    return { ...item, quotaRelations, quotaItemIds: [...new Set(quotaRelations.map(row => row.quotaItemId).filter(Boolean))], quotaCount: quotaRelations.length, referenceCurrency: composition.currency, referencePriceStatus: composition.priceStatus, referenceUnitPrice: composition.unitPrice, referenceBreakdown: composition.breakdown };
  },
  async options(field) {
    return [...new Set((await boqLibraryRepo.all()).map(item => clean(item[field])).filter(Boolean))].sort();
  },
  async save(data) {
    return transactRecords(async repos => {
      const all = await repos.boqLibraryRepo.all();
      const old = data.id ? all.find(item => item.id === data.id) : null;
      if (data.id && !old) throw new Error('清单已删除');
      const item = normalizeLibraryItem({ ...old, ...data, id: data.id || uid() });
      if (!item.name || !item.unit) throw new Error('请填写清单名称和单位');
      const duplicate = findDuplicateLibraryItem(all, item, item.id);
      if (duplicate) throw new Error(`已存在相同清单：${duplicate.code || duplicate.name}`);
      for (const field of ['quotaRelations','quotaCount','referenceUnitPrice','referencePriceStatus','referenceCurrency','referenceBreakdown']) delete item[field];
      if (old) {
        for (const field of ['createdAt', 'referenceCount', 'lastReferencedAt', 'lastReferencedProjectName']) item[field] = old[field];
      }
      if (Array.isArray(data.quotaRelations) || Array.isArray(data.quotaItemIds)) {
        const quotas = new Map((await repos.quotaRepo.all()).map(row => [row.id, row]));
        const previous = old ? await loadLibraryLinks(repos, old) : [];
        const links = Array.isArray(data.quotaRelations) ? data.quotaRelations.map(link => {
          const quota = quotas.get(link.quotaItemId);
          const base = defaultQuotaLink(item, quota, link.quotaItemId);
          const provided = finiteAmount(link.quantityValue) !== null;
          if (link.quantityValue != null && link.quantityValue !== '' && !provided) throw new Error('套用量必须是有效数字');
          return { ...base, ...link, quotaSnapshot: link.quotaSnapshot || base.quotaSnapshot,
            quantityValue: provided ? Number(link.quantityValue) : base.quantityValue,
            quantityStatus: link.quantityStatus || (provided ? 'confirmed' : base.quantityStatus),
            quantityOrigin: link.quantityOrigin || (provided ? 'manual' : base.quantityOrigin),
            referenceStatus: quota ? link.referenceStatus || 'active' : 'missing' };
        }) : item.quotaItemIds.flatMap(id => {
          const matches = previous.filter(row => row.quotaItemId === id);
          return matches.length ? matches : [defaultQuotaLink(item, quotas.get(id), id)];
        });
        await storeLibraryLinks(repos, item, links);
      }
      await repos.boqLibraryRepo.upsert(item);
      return item;
    });
  },
  async copy(id) {
    return transactRecords(async repos => {
      const all = await repos.boqLibraryRepo.all();
      const source = all.find(item => item.id === id);
      if (!source) throw new Error('清单不存在');
      const links = await loadLibraryLinks(repos, source);
      const names = new Set(all.map(item => item.name));
      let name = `${source.name}（副本）`;
      for (let number = 2; names.has(name); number++) name = `${source.name}（副本 ${number}）`;
      const clone = normalizeLibraryItem({ ...source, id: uid(), code: '', createdAt: now(), name,
        referenceCount: 0, lastReferencedAt: '', lastReferencedProjectName: '' });
      delete clone.quotaRelations;
      await storeLibraryLinks(repos, clone, links.map(link => ({ ...link, id: '' })));
      await repos.boqLibraryRepo.upsert(clone);
      return clone;
    });
  },
  async remove(id) {
    return transactRecords(async repos => {
      const relations = await repos.boqLibraryQuotaRelationRepo.all();
      await repos.boqLibraryQuotaRelationRepo.replaceAll(relations.filter(row => row.boqLibraryItemId !== id));
      await repos.boqLibraryRepo.replaceAll((await repos.boqLibraryRepo.all()).filter(row => row.id !== id));
    });
  },
  async batchUpdate(ids, patch) {
    const all = await boqLibraryRepo.all();
    const target = new Set(ids);
    const updated = all.map(item => target.has(item.id) ? normalizeLibraryItem({ ...item, ...patch }, { preserveCreatedAt: true }) : item);
    await boqLibraryRepo.replaceAll(updated);
    return updated.filter(item => target.has(item.id));
  },
  async importFromExcel(file) {
    const rows = await parseExcel(file);
    return this.importRows(rows.map(rowToBoqLibraryItem));
  },
  async importRows(rows = [], { updateExisting = true, choices = {}, repos = { boqLibraryRepo, quotaRepo, boqLibraryQuotaRelationRepo } } = {}) {
    const [originalItems, quotas, originalRelations] = await Promise.all([repos.boqLibraryRepo.all(), repos.quotaRepo.all(), repos.boqLibraryQuotaRelationRepo.all()]);
    const items = originalItems.map(item => ({ ...item }));
    const byIdentity = indexIdentities(items, libraryIdentity);
    const updatedRelations = new Map();
    const result = { total: rows.length, success: 0, added: 0, updated: 0, skipped: 0, failed: 0, warnings: [], rows: [] };
    rows.forEach((raw, index) => {
      const item = normalizeLibraryItem(raw);
      const location = `${raw.sheetName ? `${raw.sheetName} · ` : ''}第 ${raw.sourceRowNumber || index + 2} 行`;
      const issues = [];
      if (!item.name || !item.unit) {
        const message = '缺少清单名称或单位';
        result.failed++;
        result.warnings.push(`${location} ${message}`);
        result.rows.push({ index, status: 'error', issues: [{ severity: 'error', message }] });
        return;
      }
      const quotaRefs = raw.quotaRefs || raw.quotaItemIds || [];
      const refs = (Array.isArray(quotaRefs) ? quotaRefs : clean(quotaRefs).split(/[，,;；\s]+/)).map(clean).filter(Boolean);
      const matched = refs.map(ref => {
        const byId = quotas.find(quota => quota.id === ref);
        if (byId) return byId;
        const codes = quotas.filter(quota => quota.code === ref);
        const matches = codes.length ? codes : quotas.filter(quota => quota.name === ref);
        return matches.length === 1 ? matches[0] : null;
      });
      const unmatched = refs.filter((ref, refIndex) => !matched[refIndex]);
      if (unmatched.length) {
        const message = `关联定额未匹配到唯一记录：${unmatched.join('、')}，本次未更新定额关系`;
        result.warnings.push(`${location} ${message}`);
        issues.push({ severity: 'warning', code: 'unmatched_quota_refs', message });
      }
      const identity = libraryIdentity(item);
      const match = resolveImportMatch(byIdentity.get(identity), choices[raw.rowId]);
      if (match.status) {
        result[match.status === 'conflict' ? 'failed' : 'skipped']++;
        result.rows.push({ index, ...match, issues: [{ severity: match.status === 'conflict' ? 'error' : 'warning', message: match.message }] });
        return;
      }
      const existing = match.existing;
      delete item.rowId;
      if (existing && !updateExisting) {
        const message = `与已有清单“${existing.code || existing.name}”身份相同，已跳过更新`;
        result.skipped++;
        result.warnings.push(`${location} ${message}`);
        result.rows.push({ index, status: 'skipped', targetId: existing.id, alternatives: match.alternatives, issues: [...issues, { severity: 'warning', message }] });
        return;
      }
      const replaceRelations = refs.length > 0 && !unmatched.length;
      item.quotaItemIds = replaceRelations ? [...new Set(matched.map(quota => quota.id))] : existing?.quotaItemIds || [];
      if (existing) {
        for (const key of ['referenceCount', 'lastReferencedAt', 'lastReferencedProjectName', 'status']) item[key] = existing[key] ?? item[key];
      }
      const changes = importFieldChanges(existing, item);
      if (existing) { Object.assign(existing, { ...item, id: existing.id, createdAt: existing.createdAt }); result.updated++; }
      else { item.id = uid(); items.push(item); byIdentity.set(identity, [item]); result.added++; }
      const owner = existing || item;
      if (replaceRelations) {
        const oldRelations = updatedRelations.get(owner.id) || originalRelations.filter(row => row.boqLibraryItemId === owner.id);
        const retained = oldRelations.filter(row => item.quotaItemIds.includes(row.quotaItemId));
        const uniqueQuotas = new Map(matched.map(quota => [quota.id, quota]));
        const added = [...uniqueQuotas.values()].filter(quota => !retained.some(row => row.quotaItemId === quota.id))
          .map((quota, index) => normalizeQuotaRelation(defaultQuotaLink(owner, quota), { ownerId: owner.id, order: retained.length + index }));
        const nextRelations = [...retained, ...added];
        updatedRelations.set(owner.id, nextRelations);
      }
      result.success++;
      result.rows.push({ index, status: existing ? 'updated' : 'created', targetId: owner.id, alternatives: match.alternatives, changes, issues });
    });
    const relations = originalRelations.filter(row => !updatedRelations.has(row.boqLibraryItemId)).concat([...updatedRelations.values()].flat());
    try {
      if (result.success) await repos.boqLibraryRepo.replaceAll(items);
      if (updatedRelations.size) await repos.boqLibraryQuotaRelationRepo.replaceAll(relations);
    } catch (cause) {
      const rollback = await Promise.allSettled([repos.boqLibraryRepo.replaceAll(originalItems), repos.boqLibraryQuotaRelationRepo.replaceAll(originalRelations)]);
      const message = rollback.some(result => result.status === 'rejected')
        ? '清单导入失败，原数据未能完全恢复'
        : '清单导入失败，已恢复导入前数据';
      throw new Error(message, { cause });
    }
    return result;
  },
  async applyToProject(libraryItemId, projectId) {
    return transactRecords(async repos => {
      const item = await repos.boqLibraryRepo.findById(libraryItemId);
      if (!item) throw new Error('清单库条目不存在');
      if (item.status === 'inactive') throw new Error('该清单已停用');
      const project = assertProjectEditable(await repos.projectRepo.findById(projectId));
      const links = await loadLibraryLinks(repos, item);
      if (links.some(link => link.referenceStatus === 'missing')) throw new Error('关联定额已删除，请先编辑清单并核对套用关系');
      if (links.some(link => link.quantityStatus === 'needs_review')) throw new Error('定额套用量待确认，请先编辑清单并核对用量');
      const projectCurrency = normalizeCurrency(project.currency);
      if (links.some(link => normalizeCurrency(link.quotaSnapshot?.currency) !== projectCurrency)) {
        throw new Error(`清单库中的定额币种与项目本位币 ${projectCurrency} 不一致，不能直接套用。`);
      }
      const qty = Number(item.defaultQty) || 0;
      const composition = calculateQuotaRelations(links, qty);
      if (links.length && !composition.calculable) throw new Error('总套用量需要大于零的清单工程量，请先编辑清单');
      const line = {
        id: uid(), projectId, boqLibraryItemId: item.id, quotaItemId: links.length === 1 ? links[0].quotaItemId : '',
        code: item.code, name: item.name, feature: item.feature, unit: item.unit, qty, factor: 1,
        pricingMode: links.length ? 'composition' : 'manual', compositionUnitPrice: composition.unitPrice,
        unitPrice: composition.unitPrice, amount: composition.lineAmount, quotaPriceStatus: links.length ? composition.priceStatus : '',
        priceMissing: composition.priceStatus === 'missing', structureGroup: item.structureGroup || groupForLine(item),
      };
      await repos.boqRepo.upsert(line);
      await storeProjectLinks(repos, links, projectId, line.id);
      await repos.boqLibraryRepo.update(item.id, { referenceCount: (Number(item.referenceCount) || 0) + 1,
        lastReferencedAt: now(), lastReferencedProjectName: project.name || '', updatedAt: now() });
      await recomputeProjectCost(projectId, repos);
      return line;
    });
  },
};
