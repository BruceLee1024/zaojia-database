// 报价版本服务：当前清单的不可变快照、恢复与对比
import { versionRepo } from '../data/repository.js?v=6.15';
import { lineMissingPrice, parseQuotaUnit, unitKey } from '../utils/quotaPricing.js?v=6.15';
import { calculateCostAmount, hasCostPrice, normalizeCostSettings } from './costEstimationService.js?v=6.15';
import { indexIdentities } from './importIdentity.js?v=6.15';
import { uid } from '../utils/dom.js?v=6.15';
import { normalizeCurrency } from '../utils/currency.js?v=6.15';
import { storedLineAmount } from '../utils/costing.js?v=6.15';
import { dataEngineService } from './dataEngineService.js?v=6.15';
import { groupForLine } from './boqService.js?v=6.15';
import { assertProjectEditable } from './projectLockService.js?v=6.15';
import { transactRecords } from '../data/importRepository.js?v=6.15';
import { projectPricingBasis } from '../utils/pricingBasis.js?v=6.15';

const QUOTE_PROJECT_FIELDS = [
  'name', 'code', 'type', 'scale', 'dailyCapacity', 'area', 'region', 'pricingRegion', 'pricingDate', 'priceYear', 'stage',
];

const LINE_FIELDS = [
  'quotaItemId', 'code', 'name', 'feature', 'unit', 'qty', 'factor', 'unitPrice', 'amount', 'priceMissing', 'structureGroup',
  'laborAmount', 'machineAmount', 'provisionalAmount',
  'lineType', 'sourceTableKind', 'chargeType', 'sourceAmountProvided',
  'sourceSheetName', 'sourceDocumentTitle', 'sourceUnitName', 'sourceSectionCode', 'sourceSectionName', 'sourceSectionPath',
  'sourceSectionRowNumber', 'sourceRowNumber', 'sourceRowNumbers', 'restoredFromVersionId', 'sourceAmount', 'amountRule', 'batchId', 'sourceName', 'regionId',
  'resourceItemId', 'resourcePriceId', 'resourceSnapshot', 'resourcePriceSnapshot', 'resourceReferenceStatus', 'resourceReferenceNote',
  'linkedResourceItemId', 'linkedResourceSnapshot', 'linkedEquipmentLineId', 'linkedResourceReferenceStatus', 'linkedResourceReferenceNote',
  'installationResourceItemId', 'manualInstallationResourceId',
  'quotaPriceStatus', 'pricingMode', 'compositionUnitPrice', 'boqLibraryItemId', 'quotaRelations',
  'sourceCurrency',
];

const COST_LINE_FIELDS = [
  'costUnitPrice', 'costSource', 'costSourceRef', 'costNote', 'costIncluded', 'costReviewStatus', 'costUpdatedAt',
];

export function hasCostSnapshot(version) {
  return version.costSettings != null && typeof version.costSettings === 'object' && !Array.isArray(version.costSettings);
}

export const versionService = {
  async createFromCurrent(projectId, { name, note = '', correctsVersionId = '', repos } = {}) {
    if (!repos) return transactRecords(workspace => this.createFromCurrent(projectId, { name, note, correctsVersionId, repos: workspace }));
    const [project, lines, quotaRelations] = await Promise.all([
      repos.projectRepo.findById(projectId),
      repos.boqRepo.byProject(projectId),
      repos.projectBoqQuotaRelationRepo.byProject(projectId),
    ]);
    if (!project) throw new Error('项目不存在');
    let original;
    if (correctsVersionId) {
      assertProjectEditable(project);
      original = await repos.versionRepo.findById(correctsVersionId);
      if (!original || original.projectId !== projectId) throw new Error('待校正的原版本不属于当前项目');
      if (!String(note).trim()) throw new Error('请记录校正所依据的表格或行号');
    }

    const snapshotLines = lines.map(line => snapshotLine(line, quotaRelations.filter(relation => relation.projectBoqLineId === line.id)));
    const totalCost = snapshotLines.reduce((sum, line) => sum + storedLineAmount(line), 0);
    const version = {
      id: uid(),
      ...(original && { correctsVersionId: original.id, originalVersionName: original.name }),
      projectId,
      name: (name || '').trim() || defaultVersionName(),
      note: (note || '').trim(),
      projectSnapshot: snapshotQuoteProject(project),
      createdAt: new Date().toISOString(),
      totalCost,
      currency: normalizeCurrency(project.currency),
      pricingBasis: projectPricingBasis(project),
      lineCount: snapshotLines.length,
      missingPriceCount: snapshotLines.filter(line => lineMissingPrice(line)).length,
      costSettings: normalizeCostSettings(project.costSettings ?? {}),
      costUpdatedAt: project.costUpdatedAt || '',
      lines: snapshotLines,
    };
    await repos.versionRepo.upsert(version);
    await dataEngineService.ingestVersion(version.id, repos);
    return version;
  },

  async listByProject(projectId) {
    const versions = await versionRepo.byProject(projectId);
    return versions.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
  },

  async get(versionId) {
    return await versionRepo.findById(versionId);
  },

  async restore(versionId) {
    return transactRecords(async repos => {
      const version = await repos.versionRepo.findById(versionId);
      if (!version) throw new Error('版本不存在');
      const project = assertProjectEditable(await repos.projectRepo.findById(version.projectId));
      if (version.currency && normalizeCurrency(version.currency) !== normalizeCurrency(project.currency)) {
        throw new Error('报价版本币种与当前项目本位币不一致，请核对后恢复');
      }
      const [allLines, allQuotaRelations] = await Promise.all([repos.boqRepo.all(), repos.projectBoqQuotaRelationRepo.all()]);
      const currentLines = allLines.filter(line => line.projectId === version.projectId);
      const removedIds = new Set(currentLines.map(line => line.id));
      let backup = null;
      if (currentLines.length || project.costSettings) {
        backup = {
          id: uid(),
          projectId: version.projectId,
          projectSnapshot: snapshotQuoteProject(project),
          name: `恢复前备份 ${defaultVersionName().replace('报价版本 ', '')}`,
          note: `恢复「${version.name}」前自动生成，避免误覆盖工作稿。`,
          createdAt: new Date().toISOString(),
          totalCost: currentLines.reduce((sum, line) => sum + storedLineAmount(line), 0),
          currency: normalizeCurrency(project.currency),
          pricingBasis: projectPricingBasis(project),
          lineCount: currentLines.length,
          missingPriceCount: currentLines.filter(line => lineMissingPrice(line)).length,
          backupOfRestoreId: version.id,
          costSettings: normalizeCostSettings(project.costSettings ?? {}),
          costUpdatedAt: project.costUpdatedAt || '',
          lines: currentLines.map(line => snapshotLine(line, allQuotaRelations.filter(relation => relation.projectBoqLineId === line.id))),
        };
        await repos.versionRepo.upsert(backup);
        await dataEngineService.ingestVersion(backup.id, repos);
      }
      const versionLines = version.lines || [];
      const hasSavedCosts = hasCostSnapshot(version);
      const legacyMatches = hasSavedCosts ? null : matchLegacyCostLines(versionLines, currentLines);
      const restoredQuotaRelations = [];
      const restoreRows = versionLines.map(source => ({ source, id: uid() }));
      const restoredIds = new Map(restoreRows.map(({ source, id }) => [source.id, id]));
      const restored = restoreRows.map(({ source, id }) => {
        (source.quotaRelations || []).forEach((relation, index) => restoredQuotaRelations.push({
          ...cloneValue(relation), id: uid(), projectId: version.projectId, projectBoqLineId: id,
          sortOrder: Number.isFinite(Number(relation.sortOrder)) ? Number(relation.sortOrder) : index,
        }));
        const costLine = hasSavedCosts ? source : legacyMatches.get(source) ?? null;
        const line = { ...snapshotLine(source, undefined, costLine), id, restoredFromVersionId: version.id, projectId: version.projectId, priceMissing: lineMissingPrice(source) };
        delete line.quotaRelations;
        if (restoredIds.has(line.linkedEquipmentLineId)) line.linkedEquipmentLineId = restoredIds.get(line.linkedEquipmentLineId);
        return line;
      });
      await repos.boqRepo.replaceAll([
        ...allLines.filter(line => line.projectId !== version.projectId),
        ...restored,
      ]);
      await repos.projectBoqQuotaRelationRepo.replaceAll([
        ...allQuotaRelations.filter(relation => relation.projectId !== version.projectId && !removedIds.has(relation.projectBoqLineId)),
        ...restoredQuotaRelations,
      ]);
      const candidates = await repos.dataCandidateRepo.all();
      const remainingCandidates = candidates.filter(record => !removedIds.has(record.lineId));
      if (remainingCandidates.length !== candidates.length) await repos.dataCandidateRepo.replaceAll(remainingCandidates);
      const total = restored.reduce((sum, line) => sum + storedLineAmount(line), 0);
      await repos.projectRepo.update(version.projectId, {
        totalCost: total,
        ...(hasSavedCosts && {
          costSettings: normalizeCostSettings(version.costSettings),
          costUpdatedAt: version.costUpdatedAt || '',
        }),
      });
      return { version, backup, restoredCount: restored.length, totalCost: total };
    });
  },

  async compare(leftId, rightId) {
    const [left, right] = await Promise.all([
      versionRepo.findById(leftId),
      versionRepo.findById(rightId),
    ]);
    if (!left || !right) throw new Error('请选择两个有效版本');
    const leftMap = mapByLineKey(left.lines || []);
    const rightMap = mapByLineKey(right.lines || []);
    const added = [];
    const removed = [];
    const modified = [];

    rightMap.forEach((rightLine, key) => {
      const leftLine = leftMap.get(key);
      if (!leftLine) {
        added.push(rightLine);
        return;
      }
      const changes = diffLine(leftLine, rightLine);
      if (changes.length) modified.push({ key, left: leftLine, right: rightLine, changes });
    });
    leftMap.forEach((leftLine, key) => {
      if (!rightMap.has(key)) removed.push(leftLine);
    });

    return {
      left,
      right,
      totalDelta: (right.totalCost || 0) - (left.totalCost || 0),
      added,
      removed,
      modified,
      categorySummary: categoryDiff(left.lines || [], right.lines || []),
    };
  },

  async remove(versionId) {
    return transactRecords(async repos => {
      const version = await repos.versionRepo.findById(versionId);
      if (!version) return;
      const project = await repos.projectRepo.findById(version.projectId);
      if (project?.status === 'archived' && project.archivedSnapshotVersionId === versionId) {
        throw new Error('当前案例的归档版本不能删除，请先解锁修订。');
      }
      await repos.versionRepo.replaceAll((await repos.versionRepo.all()).filter(row => row.id !== versionId));
    });
  },
};

export function exportVersionDiffText(diff) {
  const lines = [
    `报价版本对比：${diff.left.name} -> ${diff.right.name}`,
    `版本A总价：${formatMoney(diff.left.totalCost || 0)}`,
    `版本B总价：${formatMoney(diff.right.totalCost || 0)}`,
    `总价变化：${diff.totalDelta >= 0 ? '+' : ''}${formatMoney(diff.totalDelta)}`,
    '',
    '分类汇总差异',
    ...diff.categorySummary.map(row => `${row.label}：${formatMoney(row.leftAmount)} -> ${formatMoney(row.rightAmount)}，变化 ${row.delta >= 0 ? '+' : ''}${formatMoney(row.delta)}`),
    '',
    `新增项 ${diff.added.length} 条`,
    ...diff.added.map(line => `+ ${line.name || '未命名'} ${line.qty || 0}${line.unit || ''} ${formatMoney(storedLineAmount(line))}`),
    '',
    `删除项 ${diff.removed.length} 条`,
    ...diff.removed.map(line => `- ${line.name || '未命名'} ${line.qty || 0}${line.unit || ''} ${formatMoney(storedLineAmount(line))}`),
    '',
    `修改项 ${diff.modified.length} 条`,
    ...diff.modified.map(item => `* ${item.right.name || '未命名'}：${item.changes.map(c => `${c.label} ${c.before} -> ${c.after}`).join('；')}`),
  ];
  return lines.join('\n');
}

export function defaultVersionName(date = new Date()) {
  const pad = n => String(n).padStart(2, '0');
  return `报价版本 ${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function lineKey(line) {
  return line.quotaItemId || (line.resourceItemId ? `resource:${line.resourceItemId}` : '') || [line.code, line.name, line.feature, line.unit].map(v => v || '').join('|');
}

function snapshotLine(line, quotaRelations = line.quotaRelations || [], costLine = line) {
  const copy = {};
  LINE_FIELDS.forEach(field => {
    const value = line[field] ?? (field === 'factor' ? 1 : '');
    copy[field] = cloneValue(value);
  });
  copy.qty = Number(copy.qty) || 0;
  copy.factor = Number(copy.factor) || 1;
  copy.unitPrice = Number(copy.unitPrice) || 0;
  copy.amount = storedLineAmount(line);
  copy.sourceAmount = line.sourceAmount ?? null;
  copy.priceMissing = lineMissingPrice(line);
  copy.structureGroup = copy.structureGroup || groupForLine(copy);
  copy.quotaRelations = cloneValue(quotaRelations);
  copy.id = line.id || uid();
  if (costLine) {
    for (const field of COST_LINE_FIELDS) {
      if (Object.hasOwn(costLine, field)) copy[field] = cloneValue(costLine[field]);
    }
    if (hasCostPrice(copy)) copy.costAmount = calculateCostAmount(copy);
  }
  return copy;
}

function matchLegacyCostLines(versionLines, currentLines) {
  const versionById = indexIdentities(versionLines, line => line.id);
  const currentById = indexIdentities(currentLines, line => line.id);
  const versionByIdentity = indexIdentities(versionLines, legacyLineIdentity);
  const currentByIdentity = indexIdentities(currentLines, legacyLineIdentity);
  const matches = new Map();
  for (const line of versionLines) {
    const unit = costUnitIdentity(line.unit);
    if (!unit) continue;
    const originals = line.id && currentById.get(line.id);
    if (originals) {
      if (originals.length === 1 && versionById.get(line.id).length === 1 && unit === costUnitIdentity(originals[0].unit)) {
        matches.set(line, originals[0]);
      }
      continue;
    }
    const identity = legacyLineIdentity(line);
    if (!identity || versionByIdentity.get(identity).length !== 1) continue;
    const candidates = currentByIdentity.get(identity);
    // An existing ID takes precedence even if its unit has since changed.
    if (candidates?.length === 1 && !versionById.has(candidates[0].id)) matches.set(line, candidates[0]);
  }
  return matches;
}

function legacyLineIdentity(line) {
  const text = value => String(value ?? '').trim();
  const code = text(line.code);
  const name = text(line.name);
  const unit = costUnitIdentity(line.unit);
  if (!code || !name || !unit) return '';
  const sectionPath = Array.isArray(line.sourceSectionPath) ? line.sourceSectionPath.map(text) : [];
  return JSON.stringify([code, name, text(line.feature), unit, text(line.lineType), text(line.sourceSheetName),
    text(line.sourceUnitName), text(line.sourceSectionCode), text(line.sourceSectionName), sectionPath]);
}

function costUnitIdentity(unit) {
  const { unitBase, normalizedUnit } = parseQuotaUnit(unit);
  const key = unitKey(normalizedUnit);
  return key && Number.isFinite(unitBase) && unitBase > 0 ? JSON.stringify([unitBase, key]) : '';
}

function cloneValue(value) {
  if (!value || typeof value !== 'object') return value;
  return typeof structuredClone === 'function'
    ? structuredClone(value)
    : JSON.parse(JSON.stringify(value));
}

function mapByLineKey(lines) {
  const map = new Map();
  lines.forEach((line, index) => {
    let key = lineKey(line);
    if (!key.replace(/\|/g, '')) key = `line-${index}`;
    while (map.has(key)) key += `#${index}`;
    map.set(key, line);
  });
  return map;
}

function diffLine(left, right) {
  const checks = [
    ['qty', '工程量'],
    ['unitPrice', '综合单价'],
    ['factor', '系数'],
    ['amount', '合价'],
  ];
  const value = (line, field) => field === 'amount' ? storedLineAmount(line) : Number(line[field] || 0);
  return checks.map(([field, label]) => ({ field, label, before: value(left, field), after: value(right, field) }))
    .filter(change => change.before !== change.after);
}

function categoryDiff(leftLines, rightLines) {
  const left = categoryTotals(leftLines);
  const right = categoryTotals(rightLines);
  const ids = [...new Set([...Object.keys(left), ...Object.keys(right)])];
  return ids.map(id => ({
    id,
    label: groupLabel(id),
    leftAmount: left[id] || 0,
    rightAmount: right[id] || 0,
    delta: (right[id] || 0) - (left[id] || 0),
  })).sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));
}

function categoryTotals(lines) {
  return lines.reduce((acc, line) => {
    const group = groupForLine(line);
    acc[group] = (acc[group] || 0) + storedLineAmount(line);
    return acc;
  }, {});
}

function groupLabel(id) {
  return {
    civil: '土建工程',
    equipment: '设备安装',
    electric: '电气自控',
    pipe: '管网管道',
    other: '其他',
  }[id] || id || '未分类';
}

function formatMoney(value) {
  return `¥${Number(value || 0).toLocaleString('zh-CN', { maximumFractionDigits: 2 })}`;
}

function snapshotQuoteProject(project) {
  return Object.fromEntries(QUOTE_PROJECT_FIELDS.map(field => [field, cloneValue(project[field] ?? '')]));
}
