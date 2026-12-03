// 工程量清单服务
import { dataCandidateRepo, boqRepo, projectBoqQuotaRelationRepo, projectRepo, quotaRepo, resourcePriceRepo, resourceRepo, versionRepo } from '../data/repository.js?v=6.15';
import { uid } from '../utils/dom.js?v=6.15';
import { pickBestQuota, categoryGuess } from '../utils/stats.js?v=6.15';
import { calculateAmount, finiteAmount, storedLineAmount, hasMissingPrice } from '../utils/costing.js?v=6.15';
import { localDateKey } from '../utils/localDate.js?v=6.15';
import { createSerializedKeyCoordinator } from '../utils/requestCoordinator.js?v=6.15';
import { assertResourceAvailableForNewUse } from './resourceService.js?v=6.15';
import { assertPriceUsableForCosting } from './resourcePriceService.js?v=6.15';
import { assertProjectEditable, assertProjectEditableById } from './projectLockService.js?v=6.15';
import { quotaPrice, quotaStatus, quotaUnitsPerLineUnit, lineMissingPrice, parseQuotaUnit } from '../utils/quotaPricing.js?v=6.15';
import { transactRecords } from '../data/importRepository.js?v=6.15';
import { calculateQuotaRelations, normalizeQuotaRelation, quotaSnapshot } from './boqQuotaRelationService.js?v=6.15';
import { normalizeCurrency } from '../utils/currency.js?v=6.15';
import { effectiveSpecialty, normalizeSpecialty, specialtyRank } from '../utils/specialty.js?v=6.15';

const equipmentPackageCoordinator = createSerializedKeyCoordinator();

export const boqService = {
  async listByProject(projectId) {
    return await boqRepo.byProject(projectId);
  },

  /** 通过定额 id 添加一条清单 */
  async addFromQuota(projectId, quotaItemId, qty = 0, { unit } = {}) {
    return transactRecords(async repos => {
      const project = await repos.projectRepo.findById(projectId);
      assertProjectEditable(project);
      const quota = await repos.quotaRepo.findById(quotaItemId);
      if (!quota) throw new Error('定额不存在');
      if (!parseQuotaUnit(quota.unit).unitBase) throw new Error('请先修正定额的计价基数');
      assertCurrencyMatch(project.currency, quota.currency, '定额');
      const lineUnit = String(unit || '').trim() || quota.unit;
      const ratio = unit ? quotaUnitsPerLineUnit(lineUnit, quota.unit) : 1;
      if (ratio === null) throw new Error('输入单位与定额单位无法换算，请按定额单位填写工程量');
      const line = {
        id: uid(), projectId, quotaItemId, code: '', name: quota.name, feature: quota.feature || '',
        specialty: normalizeSpecialty(project.specialty) || normalizeSpecialty(quota.specialty),
        unit: lineUnit, qty, factor: 1, unitPrice: quotaPrice(quota) * ratio,
        quotaPriceStatus: quotaStatus(quota), structureGroup: groupForQuota(quota),
      };
      return saveProjectQuota(repos, line, quota, ratio);
    });
  },

  /** 自然语言添加清单（用 AI 路由前的本地匹配） */
  async addByText(projectId, quotaHint, qty, { unit } = {}) {
    const [items, project] = await Promise.all([quotaRepo.all(), projectRepo.findById(projectId)]);
    assertProjectEditable(project);
    const specialty = normalizeSpecialty(project.specialty);
    const candidates = items.filter(item => normalizeCurrency(item.currency) === normalizeCurrency(project.currency)
      && (!unit || quotaUnitsPerLineUnit(unit, item.unit) !== null));
    const hit = pickBestQuota(candidates.sort((a, b) => specialtyRank(b, specialty) - specialtyRank(a, specialty)), quotaHint);
    if (!hit) throw new Error(`没找到与「${quotaHint}」匹配且币种、计量单位相容的定额`);
    return await this.addFromQuota(projectId, hit.id, qty, { unit });
  },

  /**
   * 复制已经核定的清单项。多定额组成、资源快照与计价方式一并复制，
   * 让相同构件/设备的编制从“复用已审定依据”开始，而不是重新手填。
   */
  async duplicateLine(lineId) {
    const [lines, relations] = await Promise.all([boqRepo.all(), projectBoqQuotaRelationRepo.all()]);
    const source = lines.find(line => line.id === lineId);
    if (!source) throw new Error('清单不存在');
    await assertProjectEditableById(source.projectId);
    const newId = uid();
    const copiedAt = new Date().toISOString();
    const copy = {
      ...cloneSnapshot(source),
      id: newId,
      versionOriginLineId: newId,
      copiedFromBoqLineId: source.id,
      copiedAt,
    };
    const copiedRelations = relations
      .filter(relation => relation.projectBoqLineId === source.id)
      .map(relation => ({
        ...cloneSnapshot(relation), id: uid(), projectBoqLineId: newId, createdAt: copiedAt, updatedAt: copiedAt,
      }));
    const originalProjects = await projectRepo.all();
    try {
      await Promise.all([
        boqRepo.replaceAll([...lines, copy]),
        projectBoqQuotaRelationRepo.replaceAll([...relations, ...copiedRelations]),
      ]);
      await recomputeProjectCost(source.projectId);
      return copy;
    } catch (cause) {
      await Promise.allSettled([
        boqRepo.replaceAll(lines),
        projectBoqQuotaRelationRepo.replaceAll(relations),
        projectRepo.replaceAll(originalProjects),
      ]);
      throw Object.assign(new Error('复制清单失败，已恢复复制前数据'), { code: 'BOQ_DUPLICATE_ROLLED_BACK', cause });
    }
  },

  async addEquipmentPackage(projectId, resourceId, priceId, qty, { installQuotaId } = {}) {
    return equipmentPackageCoordinator.run('project_boq', async () => {
      const [project, resource, price, installQuota] = await Promise.all([
      projectRepo.findById(projectId),
      resourceRepo.findById(resourceId),
      resourcePriceRepo.findById(priceId),
      installQuotaId ? quotaRepo.findById(installQuotaId) : null,
      ]);
      if (!project) throw new Error('项目不存在');
    assertProjectEditable(project);
    if (!resource || resource.resourceType !== 'equipment') throw new Error('只能将设备加入项目');
    assertResourceAvailableForNewUse(resource);
    if (!price || price.resourceId !== resourceId) throw new Error('设备价格不存在或不属于当前设备');
    assertCurrencyMatch(project.currency, price.currency, '设备价格');
    assertPriceUsableForCosting(price, resource, {
      context: 'equipment', pricingContext: { projectId: project.id, region: project.pricingRegion, asOf: project.pricingDate },
    });
    const quantity = Number(qty);
    if (!Number.isFinite(quantity) || quantity < 0) throw new Error('设备数量不能为负数');
    if (installQuotaId && !installQuota) throw new Error('安装定额不存在');
    if (installQuota) assertCurrencyMatch(project.currency, installQuota.currency, '安装定额');
    if (price.priceBasis === 'installed_composite' && installQuotaId) throw new Error('安装综合价不能重复计取安装定额');

    const [originalLines, originalProjects] = await Promise.all([boqRepo.all(), projectRepo.all()]);
    const equipmentLine = {
      id: uid(),
      projectId,
      quotaItemId: '',
      resourceItemId: resource.id,
      resourcePriceId: price.id,
      resourceSnapshot: cloneSnapshot(resource),
      resourcePriceSnapshot: cloneSnapshot(price),
      code: resource.code || '',
      name: resource.name,
      feature: [resource.specModel, resource.brand || resource.manufacturer].filter(Boolean).join('；'),
      unit: resource.unit,
      qty: quantity,
      factor: 1,
      unitPrice: Number(price.unitPrice),
      amount: calculateAmount(quantity, price.unitPrice, 1),
      priceMissing: false,
      structureGroup: 'equipment',
    };
    const created = [equipmentLine];
    if (installQuota) {
      const installRatio = quotaUnitsPerLineUnit(resource.unit, installQuota.unit || resource.unit);
      if (installRatio === null) throw new Error('安装定额与设备的计量单位无法换算，请单独加入安装定额并填写工程量');
      const installPrice = quotaPrice(installQuota) * installRatio;
      created.push({
        id: uid(),
        projectId,
        quotaItemId: installQuota.id,
        linkedResourceItemId: resource.id,
        linkedResourceSnapshot: cloneSnapshot(resource),
        linkedEquipmentLineId: equipmentLine.id,
        code: '',
        name: installQuota.name,
        feature: installQuota.feature || '',
        unit: resource.unit,
        qty: quantity,
        factor: 1,
        unitPrice: installPrice,
        amount: calculateAmount(quantity, installPrice, 1),
        quotaPriceStatus: quotaStatus(installQuota), priceMissing: quotaStatus(installQuota) === 'missing',
        structureGroup: 'equipment',
      });
    }
    try {
      await boqRepo.replaceAll([...originalLines, ...created]);
      await recomputeProjectCost(projectId);
      return created;
    } catch (error) {
      const rollback = await Promise.allSettled([
        boqRepo.replaceAll(originalLines),
        projectRepo.replaceAll(originalProjects),
      ]);
      const rollbackCauses = rollback.filter(result => result.status === 'rejected').map(result => result.reason);
      if (rollbackCauses.length) {
        throw Object.assign(new Error('设备包写入失败，且原数据未能完全恢复。'), {
          code: 'EQUIPMENT_PACKAGE_PARTIAL_RECOVERY', cause: error, rollbackCauses,
        });
      }
      throw Object.assign(new Error('设备包写入失败，原数据已恢复。'), {
        code: 'EQUIPMENT_PACKAGE_ROLLED_BACK', cause: error,
      });
    }
    });
  },

  /** 修改一条 */
  async update(id, patch, { expectedCurrency } = {}) {
    return transactRecords(async repos => {
      const previous = await repos.boqRepo.findById(id);
      if (!previous) return null;
      const project = assertProjectEditable(await repos.projectRepo.findById(previous.projectId));
      if (expectedCurrency) assertCurrencyMatch(project.currency, expectedCurrency, '预览价格');
      const updated = { ...previous, ...patch };
      const unitChanged = String(updated.unit || '').trim() !== String(previous.unit || '').trim();
      const unitPriceEdited = 'unitPrice' in patch && finiteAmount(patch.unitPrice) !== finiteAmount(previous.unitPrice);
      const quotaChanged = updated.quotaItemId !== previous.quotaItemId;
      if (quotaChanged && updated.quotaItemId) {
        const quota = await repos.quotaRepo.findById(updated.quotaItemId);
        if (!quota) throw new Error('定额已变更，请重新选择');
        assertCurrencyMatch(project.currency, quota.currency, '定额');
      }
      const priceChanged = ['qty', 'unitPrice', 'factor'].some(key => key in patch && Number(updated[key]) !== Number(previous[key]));
      const composition = updated.pricingMode === 'composition';
      let links = unitChanged || (composition && (priceChanged || updated.pricingMode !== previous.pricingMode))
        ? (await repos.projectBoqQuotaRelationRepo.byProject(previous.projectId)).filter(row => row.projectBoqLineId === id) : [];
      const basedOnQuota = links.length > 0 || Boolean(previous.quotaItemId);
      if (unitChanged && basedOnQuota) {
        const ratio = quotaUnitsPerLineUnit(updated.unit, previous.unit);
        if (ratio === null && (links.length || !lineMissingPrice(previous))) {
          throw new Error('原单位与新单位无法直接换算，请用「替换定额」并填写新单位的工程量');
        }
        if (ratio !== null && ratio !== 1) {
          links = links.map(link => link.quantityBasis === 'total' ? link
            : { ...link, quantityValue: link.quantityOrigin === 'unit'
              ? quotaUnitsPerLineUnit(updated.unit, link.quotaSnapshot?.unit) ?? (finiteAmount(link.quantityValue) ?? 1) * ratio
              : (finiteAmount(link.quantityValue) ?? 1) * ratio });
          for (const link of links) await repos.projectBoqQuotaRelationRepo.upsert(link);
          if (!composition && !unitPriceEdited) updated.unitPrice = Number(previous.unitPrice || 0) * ratio;
        }
      }
      if (!composition && updated.quotaItemId && unitPriceEdited) {
        updated.quotaPriceStatus = quotaStatus({ priceTotal: updated.unitPrice });
      }
      if (priceChanged || (unitChanged && basedOnQuota) || updated.pricingMode !== previous.pricingMode) {
        if (previous.amountRule) updated.amountRule = 'calculated';
        if (composition && !(Number(updated.qty) > 0) && links.some(link => link.quantityBasis === 'total')) {
          throw new Error('清单含总套用量，请填写大于零的工程量');
        }
        repriceLine(updated, links);
      }
      updated.priceMissing = lineMissingPrice(updated);
      await repos.boqRepo.update(id, updated);
      await recomputeProjectCost(updated.projectId, repos);
      return updated;
    });
  },

  /** 删除一条 */
  async remove(id) {
    const all = await boqRepo.all();
    const b = all.find(x => x.id === id);
    if (!b) return;
    await assertProjectEditableById(b.projectId);
    const relations = await projectBoqQuotaRelationRepo.all();
    await Promise.all([boqRepo.remove(id), projectBoqQuotaRelationRepo.replaceAll(relations.filter(row => row.projectBoqLineId !== id))]);
    await recomputeProjectCost(b.projectId);
  },

  /** 批量调价 */
  async batchAdjust(projectId, target, factor) {
    return transactRecords(async repos => {
      assertProjectEditable(await repos.projectRepo.findById(projectId));
      const all = await repos.boqRepo.all();
      const lines = all.filter(line => line.projectId === projectId && (target === '全部' || target === '所有' || `${line.name} ${line.feature || ''}`.includes(target)));
      if (!lines.length) return 0;
      const linksByLine = new Map();
      if (lines.some(line => line.pricingMode === 'composition')) {
        for (const link of await repos.projectBoqQuotaRelationRepo.byProject(projectId)) {
          if (!linksByLine.has(link.projectBoqLineId)) linksByLine.set(link.projectBoqLineId, []);
          linksByLine.get(link.projectBoqLineId).push(link);
        }
      }
      for (const line of lines) {
        line.factor = (line.factor || 1) * factor;
        repriceLine(line, linksByLine.get(line.id) || []);
        if (line.amountRule) line.amountRule = 'calculated';
        line.priceMissing = lineMissingPrice(line);
      }
      await repos.boqRepo.replaceAll(all);
      await recomputeProjectCost(projectId, repos);
      return lines.length;
    });
  },

  /** 导入 Excel 转换后的清单行 */
  async importLines(projectId, rows, { mode = 'append', amountRule = 'calculated', batchId = uid(), expectedCurrency, repos } = {}) {
    if (!repos) return transactRecords(workspace => this.importLines(projectId, rows, { mode, amountRule, batchId, expectedCurrency, repos: workspace }));
    const [all, quotaItems, originalProjects] = await Promise.all([repos.boqRepo.all(), repos.quotaRepo.all(), repos.projectRepo.all()]);
    const project = assertProjectEditable(originalProjects.find(project => project.id === projectId));
    if (expectedCurrency) assertCurrencyMatch(project.currency, expectedCurrency, '草稿计价');
    const candidates = quotaItems.filter(item => normalizeCurrency(item.currency) === normalizeCurrency(project.currency));
    const quotasById = new Map(quotaItems.map(item => [item.id, item]));
    const imported = [];
    const newRelations = [];
    const rowResults = [];
    const warnings = [];

    rows.forEach((row, index) => {
      if (!row.name) {
        warnings.push(`第 ${index + 1} 行缺少项目名称`);
        rowResults.push({ index, status: 'error', issues: [{ severity: 'error', message: '缺少项目名称' }] });
        return;
      }
      if (row.sourceCurrency && normalizeCurrency(row.sourceCurrency, '') !== normalizeCurrency(project.currency)) {
        const message = `源表币种 ${row.sourceCurrency} 与项目本位币 ${normalizeCurrency(project.currency)} 不一致`;
        warnings.push(`第 ${row.sourceRowNumber || index + 1} 行${message}`);
        rowResults.push({ index, status: 'error', issues: [{ severity: 'error', code: 'boq_currency_mismatch', message }] });
        return;
      }
      const explicitQuota = row.quotaItemId ? quotasById.get(row.quotaItemId) : null;
      if (row.quotaItemId && !explicitQuota) throw new Error('所选定额已删除，请重新生成清单草稿');
      const hit = explicitQuota || (row.lineType === 'other_charge' ? null : pickBestQuota(candidates, `${row.name} ${row.feature || ''}`));
      let unitPrice = Number(row.unitPrice || 0) || 0;
      let quotaPriceStatus;
      const unit = row.unit || explicitQuota?.unit;
      const id = uid();
      if (explicitQuota) {
        assertCurrencyMatch(project.currency, explicitQuota.currency, '定额');
        const ratio = quotaUnitsPerLineUnit(unit, explicitQuota.unit);
        if (ratio === null) throw new Error('所选定额的单位无法换算，请重新生成清单草稿');
        const quoted = quotaPrice(explicitQuota) * ratio;
        quotaPriceStatus = quotaStatus(explicitQuota);
        if (Math.abs(quoted - unitPrice) > 1e-9 || (row.quotaPriceStatus && row.quotaPriceStatus !== quotaPriceStatus)) {
          throw new Error('所选定额的单价已变化，请重新生成清单草稿后确认');
        }
        unitPrice = quoted;
        newRelations.push(projectQuotaRelation({ id, projectId }, explicitQuota, ratio));
      }
      const sourceAmount = finiteAmount(Object.hasOwn(row, 'sourceAmount') ? row.sourceAmount : row.amount);
      imported.push({
        ...row,
        id, unit,
        projectId, batchId, amountRule,
        quotaItemId: hit?.id || '',
        ...(explicitQuota ? { quotaPriceStatus } : {}),
        factor: Number(row.factor || 1) || 1,
        qty: Number(row.qty || 0) || 0,
        unitPrice,
        sourceAmount,
        amount: amountRule === 'sourceAmount' && sourceAmount !== null ? sourceAmount : calculateAmount(row.qty, unitPrice, row.factor),
        priceMissing: explicitQuota ? quotaPriceStatus === 'missing' : hasMissingPrice(unitPrice),
        structureGroup: row.structureGroup || groupForLine(row),
      });
      rowResults.push({ index, status: 'created', targetId: imported.at(-1).id, matchedQuotaId: imported.at(-1).quotaItemId });
    });

    const replacing = mode === 'replace' && imported.length > 0;
    const next = replacing
      ? [...all.filter(line => line.projectId !== projectId), ...imported]
      : [...all, ...imported];
    const previous = all.filter(line => line.projectId === projectId);
    const removed = new Set(replacing ? previous.map(line => line.id) : []);
    const originals = new Map([[repos.boqRepo, all], [repos.projectRepo, originalProjects]]);
    const previousTotal = previous.reduce((sum, line) => sum + storedLineAmount(line), 0);
    let total = previousTotal;
    try {
      if (imported.length) {
        await repos.boqRepo.replaceAll(next);
        total = await recomputeProjectCost(projectId, repos);
      }
      if (removed.size || newRelations.length) {
        for (const [repo, field, added] of [[repos.projectBoqQuotaRelationRepo, 'projectBoqLineId', newRelations], [repos.dataCandidateRepo, 'lineId', []]]) {
          if (!removed.size && !added.length) continue;
          const before = await repo.all();
          const retained = before.filter(item => !removed.has(item[field]));
          if (retained.length === before.length && !added.length) continue;
          originals.set(repo, before);
          await repo.replaceAll([...retained, ...added]);
        }
      }
    } catch (cause) {
      const rollback = await Promise.allSettled([...originals].map(([repo, records]) => repo.replaceAll(records)));
      const rollbackCauses = rollback.filter(result => result.status === 'rejected').map(result => result.reason);
      const error = new Error(rollbackCauses.length ? '清单导入失败，且原数据未能完全恢复' : '清单导入失败，已恢复导入前数据');
      error.code = rollbackCauses.length ? 'BOQ_IMPORT_PARTIAL_RECOVERY' : 'BOQ_IMPORT_ROLLED_BACK';
      error.cause = cause;
      error.rollbackCauses = rollbackCauses;
      throw error;
    }
    return {
      total: rows.length,
      success: imported.length,
      failed: rows.length - imported.length,
      missingPrice: imported.filter(line => line.priceMissing).length,
      matchedQuota: imported.filter(line => line.quotaItemId).length,
      warnings,
      totalCost: total, currency: project.currency, previousTotal,
      replaced: removed.size, replacedIds: [...removed], lines: imported, rows: rowResults, batchId,
    };
  },

  /** 项目分项造价占比 */
  async breakdown(projectId) {
    const lines = await this.listByProject(projectId);
    const groups = {};
    lines.forEach(b => {
      const cat = categoryGuess(b.name);
      groups[cat] = (groups[cat] || 0) + storedLineAmount(b);
    });
    const total = Object.values(groups).reduce((a, b) => a + b, 0) || 1;
    return {
      total: lines.reduce((s, b) => s + storedLineAmount(b), 0),
      count: lines.length,
      groups: Object.entries(groups)
        .sort((a, b) => b[1] - a[1])
        .map(([cat, amount]) => ({ cat, amount, ratio: amount / total })),
    };
  },

  async updateStructureGroup(id, structureGroup) {
    return await this.update(id, { structureGroup });
  },

  async recommendQuota(line, limit = 5) {
    const [items, project] = await Promise.all([quotaRepo.all(), line?.projectId ? projectRepo.findById(line.projectId) : null]);
    const specialty = effectiveSpecialty(line, project);
    const source = `${line?.name || ''} ${line?.feature || ''}`.trim();
    const words = source.toLowerCase().split(/[\s,，;；、/]+/).filter(w => w.length > 1);
    return items
      .map(item => {
        const blob = `${item.name || ''} ${item.feature || ''} ${(item.tags || []).join(' ')}`.toLowerCase();
        const exact = source && blob.includes(source.toLowerCase()) ? 4 : 0;
        const wordScore = words.reduce((sum, word) => sum + (blob.includes(word) ? 1 : 0), 0);
        const unitScore = item.unit && line?.unit && item.unit === line.unit ? 1.5 : 0;
        const categoryScore = groupForQuota(item) === groupForLine(line || {}) ? 1 : 0;
        const specialtyScore = specialtyRank(item, specialty);
        return { item, score: exact + wordScore + unitScore + categoryScore, specialtyScore };
      })
      .filter(x => x.score > 0)
      .sort((a, b) => b.specialtyScore - a.specialtyScore || b.score - a.score)
      .slice(0, limit)
      .map(x => ({ ...x.item, score: x.score, specialtyMatch: x.specialtyScore === 2 ? 'matched' : x.specialtyScore === 1 ? 'generic' : 'cross', requestedSpecialty: specialty }));
  },

  async replaceQuota(lineId, quotaItemId, { quantityInQuotaUnit } = {}) {
    return transactRecords(async repos => {
      const [line, quota] = await Promise.all([repos.boqRepo.findById(lineId), repos.quotaRepo.findById(quotaItemId)]);
      if (!line || !quota) throw new Error('清单或定额不存在');
      const project = await repos.projectRepo.findById(line.projectId);
      assertProjectEditable(project);
      assertCurrencyMatch(project.currency, quota.currency, '定额');
      if (!quota.unit || !parseQuotaUnit(quota.unit).unitBase) throw new Error('请先修正定额的计价单位和基数');
      const ratio = quotaUnitsPerLineUnit(line.unit, quota.unit);
      const measured = finiteAmount(quantityInQuotaUnit);
      if (ratio === null && (measured === null || measured < 0)) throw new Error('单位无法直接换算，请按新定额单位填写工程量');
      const updated = {
        ...line, quotaItemId, name: quota.name, feature: quota.feature || line.feature || '',
        unit: ratio === null ? quota.unit : line.unit, qty: ratio === null ? measured : line.qty,
        unitPrice: quotaPrice(quota) * (ratio ?? 1), pricingMode: 'manual', compositionUnitPrice: null,
        amountRule: 'calculated', quotaReferenceStatus: 'active', quotaReferenceNote: '',
        quotaPriceStatus: quotaStatus(quota), structureGroup: groupForQuota(quota),
        quotaSpecialty: normalizeSpecialty(quota.specialty),
        quotaSpecialtyMatch: specialtyRank(quota, effectiveSpecialty(line, project)) === 0 ? 'cross' : '',
      };
      return saveProjectQuota(repos, updated, quota, ratio ?? 1);
    });
  },

  async audit(projectId) {
    const [project, lines, versions, quotas, resources, resourcePrices, quotaRelations] = await Promise.all([
      projectRepo.findById(projectId),
      boqRepo.byProject(projectId),
      versionRepo.byProject(projectId),
      quotaRepo.all(),
      resourceRepo.all(),
      resourcePriceRepo.all(),
      projectBoqQuotaRelationRepo.byProject(projectId),
    ]);
    const quotaIds = new Set(quotas.map(item => item.id));
    const resourceIds = new Set(resources.map(item => item.id));
    const resourcePriceMap = new Map(resourcePrices.map(item => [item.id, item]));
    const today = localDateKey();
    const relationsByLine = new Map();
    quotaRelations.forEach(relation => { const rows = relationsByLine.get(relation.projectBoqLineId) || []; rows.push(relation); relationsByLine.set(relation.projectBoqLineId, rows); });
    const duplicateMap = new Map();
    lines.forEach(line => {
      const key = [line.name, line.feature, line.unit].map(v => String(v || '').trim()).join('|');
      duplicateMap.set(key, (duplicateMap.get(key) || 0) + 1);
    });
    const issues = {
      missingPrice: lines.filter(lineMissingPrice),
      zeroQty: lines.filter(line => !(Number(line.qty) > 0)),
      factorRisk: lines.filter(line => Number(line.factor || 1) > 1.2 || Number(line.factor || 1) < 0.8),
      unmatchedQuota: lines.filter(line => line.lineType !== 'other_charge' && !line.quotaItemId
        && !(relationsByLine.get(line.id) || []).some(row => row.quotaItemId || row.referenceStatus === 'snapshot')),
      invalidQuotaReference: lines.filter(line => line.quotaReferenceStatus === 'missing' || (line.quotaItemId && !quotaIds.has(line.quotaItemId)) || (relationsByLine.get(line.id) || []).some(row => row.referenceStatus === 'missing' || (row.quotaItemId && !quotaIds.has(row.quotaItemId)))),
      duplicate: lines.filter(line => duplicateMap.get([line.name, line.feature, line.unit].map(v => String(v || '').trim()).join('|')) > 1),
      invalidResourceReference: lines.filter(line => hasInvalidResourceReference(line, resourceIds)),
      expiredResourcePrice: lines.filter(line => isExpiredResourcePrice(line, resourcePriceMap, today)),
      missingResourcePriceBasis: lines.filter(line => hasResourcePrice(line) && !resourcePriceForLine(line, resourcePriceMap)?.priceBasis),
      duplicateEquipmentInstallation: duplicateEquipmentInstallationLines(lines, resourcePriceMap),
      missingFeature: lines.filter(line => line.lineType !== 'other_charge' && !String(line.feature || '').trim()),
      unitMismatch: lines.filter(line => {
        const quota = quotas.find(item => item.id === line.quotaItemId);
        const links = relationsByLine.get(line.id) || [];
        if (links.some(link => {
          if (link.quantityBasis === 'total' || link.quantityOrigin !== 'unit') return false;
          const expected = quotaUnitsPerLineUnit(line.unit, link.quotaSnapshot?.unit);
          return expected === null || Math.abs(expected - Number(link.quantityValue)) > Math.max(expected, Number.EPSILON) * 1e-9;
        })) return true;
        return !links.length && quota?.unit && line.unit && quotaUnitsPerLineUnit(line.unit, quota.unit) === null;
      }),
      unconfirmedQuotaQuantity: lines.filter(line => (relationsByLine.get(line.id) || []).some(row => row.quantityStatus === 'needs_review')),
      priceDeviation: lines.filter(line => isMaterialPriceDeviation(line, quotas)),
      noVersion: versions.length ? [] : [project].filter(Boolean),
    };
    const score = Math.max(0, 100
      - issues.missingPrice.length * 12
      - issues.zeroQty.length * 8
      - issues.factorRisk.length * 5
      - issues.unmatchedQuota.length * 4
      - issues.invalidQuotaReference.length * 8
      - issues.duplicate.length * 3
      - issues.invalidResourceReference.length * 8
      - issues.expiredResourcePrice.length * 5
      - issues.missingResourcePriceBasis.length * 5
      - issues.duplicateEquipmentInstallation.length * 8
      - issues.missingFeature.length * 2
      - issues.unitMismatch.length * 6
      - issues.unconfirmedQuotaQuantity.length * 4
      - issues.priceDeviation.length * 3
      - (versions.length ? 0 : 10));
    return {
      project,
      lines,
      versions,
      score,
      level: score >= 85 ? '可提交' : score >= 65 ? '需复核' : '高风险',
      issues,
      totalIssueCount: Object.values(issues).reduce((sum, arr) => sum + arr.length, 0),
    };
  },
};

function repriceLine(line, links) {
  if (line.pricingMode === 'composition' && links.length) {
    const price = calculateQuotaRelations(links, line.qty, line.factor);
    Object.assign(line, { unitPrice: price.unitPrice, compositionUnitPrice: price.unitPrice, quotaPriceStatus: price.priceStatus, amount: price.lineAmount });
  } else line.amount = calculateAmount(line.qty, line.unitPrice, line.factor);
}

async function saveProjectQuota(repos, line, quota, quantityValue) {
  line.amount = calculateAmount(line.qty, line.unitPrice, line.factor);
  line.priceMissing = lineMissingPrice(line);
  const all = await repos.projectBoqQuotaRelationRepo.all();
  const relation = projectQuotaRelation(line, quota, quantityValue);
  await repos.projectBoqQuotaRelationRepo.replaceAll([...all.filter(row => row.projectBoqLineId !== line.id), relation]);
  await repos.boqRepo.upsert(line);
  await recomputeProjectCost(line.projectId, repos);
  return line;
}

function projectQuotaRelation(line, quota, quantityValue) {
  return normalizeQuotaRelation({ quotaItemId: quota.id, quotaSnapshot: quotaSnapshot(quota), quantityValue, quantityOrigin: 'unit' },
    { scope: 'project', ownerId: line.id, projectId: line.projectId });
}

function assertCurrencyMatch(projectCurrency, sourceCurrency, sourceLabel) {
  const projectCode = normalizeCurrency(projectCurrency);
  const sourceCode = normalizeCurrency(sourceCurrency);
  if (projectCode !== sourceCode) throw new Error(`${sourceLabel}币种为 ${sourceCode}，与项目本位币 ${projectCode} 不一致，不能直接计价。`);
}

/** 重算项目总造价 */
export async function recomputeProjectCost(projectId, repos = { boqRepo, projectRepo }) {
  const lines = await repos.boqRepo.byProject(projectId);
  const total = lines.reduce((s, b) => s + storedLineAmount(b), 0);
  await repos.projectRepo.update(projectId, { totalCost: total });
  return total;
}

export function groupForLine(line = {}) {
  if (line.structureGroup) return line.structureGroup;
  const text = `${line.category || ''} ${line.majorCategory || ''} ${line.name || ''} ${line.feature || ''}`.toLowerCase();
  if (/设备|泵|鼓风|风机|闸|阀|格栅|刮泥|搅拌|曝气|加药|脱水|除臭|机械/.test(text)) return 'equipment';
  if (/电气|电缆|配电|自控|仪表|照明|接地|桥架|弱电|plc|控制/.test(text)) return 'electric';
  if (/管|管道|阀门井|检查井|井室|管网|雨水|污水管/.test(text)) return 'pipe';
  if (/土|桩|混凝土|钢筋|模板|砌|防水|抹灰|门窗|屋面|基础|垫层|墙|梁|板|装修|道路|土建/.test(text)) return 'civil';
  return 'other';
}

function groupForQuota(item = {}) {
  return groupForLine({ ...item, structureGroup: item.structureGroup || item.group });
}

function cloneSnapshot(value) {
  return typeof structuredClone === 'function'
    ? structuredClone(value)
    : JSON.parse(JSON.stringify(value));
}

function hasInvalidResourceReference(line, resourceIds) {
  if (line.resourceReferenceStatus === 'missing' || line.linkedResourceReferenceStatus === 'missing') return true;
  const ids = [line.resourceItemId, line.linkedResourceItemId].filter(Boolean);
  return ids.some(id => !resourceIds.has(id));
}

function hasResourcePrice(line) {
  return Boolean(line.resourceItemId || line.resourcePriceId || line.resourcePriceSnapshot);
}

function resourcePriceForLine(line, resourcePriceMap) {
  return line.resourcePriceSnapshot || resourcePriceMap.get(line.resourcePriceId) || null;
}

function isExpiredResourcePrice(line, resourcePriceMap, today) {
  if (!hasResourcePrice(line)) return false;
  const price = resourcePriceForLine(line, resourcePriceMap);
  return Boolean(price?.validTo && price.validTo < today);
}

function duplicateEquipmentInstallationLines(lines, resourcePriceMap) {
  const equipmentLines = lines.filter(line => line.resourceItemId);
  const equipmentById = new Map(equipmentLines.map(line => [line.id, line]));
  const equipmentByResource = new Map();
  equipmentLines.forEach(line => {
    const group = equipmentByResource.get(line.resourceItemId) || [];
    group.push(line);
    equipmentByResource.set(line.resourceItemId, group);
  });
  const duplicateLineIds = new Set();
  lines.forEach(installationLine => {
    const resourceId = installationLine.linkedResourceItemId || installationLine.installationResourceItemId || installationLine.manualInstallationResourceId;
    if (!resourceId) return;
    const candidate = installationLine.linkedEquipmentLineId
      ? equipmentById.get(installationLine.linkedEquipmentLineId)
      : ((equipmentByResource.get(resourceId) || []).length === 1 ? equipmentByResource.get(resourceId)[0] : null);
    if (!candidate || candidate.resourceItemId !== resourceId) return;
    if (resourcePriceForLine(candidate, resourcePriceMap)?.priceBasis !== 'installed_composite') return;
    duplicateLineIds.add(candidate.id);
    duplicateLineIds.add(installationLine.id);
  });
  return lines.filter(line => duplicateLineIds.has(line.id));
}

function isMaterialPriceDeviation(line, quotas) {
  if (line.lineType === 'other_charge' || line.resourceItemId || line.pricingMode === 'composition') return false;
  const quota = quotas.find(item => item.id === line.quotaItemId);
  const benchmark = quota ? quotaPrice(quota) * (quotaUnitsPerLineUnit(line.unit, quota.unit) ?? 1) : 0;
  const actual = Number(line.unitPrice || 0);
  return benchmark > 0 && actual > 0 && Math.abs(actual - benchmark) / benchmark >= 0.3;
}
