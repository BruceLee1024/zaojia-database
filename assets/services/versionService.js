// 报价版本服务：当前清单的不可变快照、恢复与对比
import { projectRepo, versionRepo } from '../data/repository.js?v=6.15';
import { lineMissingPrice, parseQuotaUnit, unitKey } from '../utils/quotaPricing.js?v=6.15';
import { calculateCostAmount, hasCostPrice, normalizeCostSettings } from './costEstimationService.js?v=6.15';
import { indexIdentities } from './importIdentity.js?v=6.15';
import { uid } from '../utils/dom.js?v=6.15';
import { formatCurrency, normalizeCurrency } from '../utils/currency.js?v=6.15';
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
    if (left.projectId !== right.projectId) throw new Error('请选择同一项目的报价版本');
    const savedCurrency = left.currency || right.currency;
    const currency = normalizeCurrency(savedCurrency || (await projectRepo.findById(left.projectId))?.currency);
    if (normalizeCurrency(right.currency, currency) !== currency) throw new Error('报价版本币种不同，无法计算价差');
    const { pairs, unmatchedLeft, unmatchedRight } = matchVersionLines(left.lines || [], right.lines || []);
    const modified = [];

    for (const [leftLine, rightLine] of pairs) {
      const changes = diffLine(leftLine, rightLine);
      if (changes.length) modified.push({ key: leftLine.id, left: leftLine, right: rightLine, changes });
    }

    return {
      left,
      right,
      currency,
      totalDelta: (right.totalCost || 0) - (left.totalCost || 0),
      added: [...unmatchedRight],
      removed: [...unmatchedLeft],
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
  const money = value => formatCurrency(value, diff.currency);
  const lines = [
    `报价版本对比：${diff.left.name} -> ${diff.right.name} (${diff.currency})`,
    `版本A总价：${money(diff.left.totalCost || 0)}`,
    `版本B总价：${money(diff.right.totalCost || 0)}`,
    `总价变化：${diff.totalDelta >= 0 ? '+' : ''}${money(diff.totalDelta)}`,
    '',
    '分类汇总差异',
    ...diff.categorySummary.map(row => `${row.label}：${money(row.leftAmount)} -> ${money(row.rightAmount)}，变化 ${row.delta >= 0 ? '+' : ''}${money(row.delta)}`),
    '',
    `新增项 ${diff.added.length} 条`,
    ...diff.added.map(line => `+ ${versionLineLabel(line)} ${line.qty || 0}${line.unit || ''} ${money(storedLineAmount(line))}`),
    '',
    `删除项 ${diff.removed.length} 条`,
    ...diff.removed.map(line => `- ${versionLineLabel(line)} ${line.qty || 0}${line.unit || ''} ${money(storedLineAmount(line))}`),
    '',
    `修改项 ${diff.modified.length} 条`,
    ...diff.modified.map(item => `* ${versionLineLabel(item.right)}：${item.changes.map(c =>
      `${c.label} ${versionChangeValue(c.before, c.field, diff.currency)} -> ${versionChangeValue(c.after, c.field, diff.currency)}`).join('；')}`),
  ];
  return lines.join('\n');
}

export function defaultVersionName(date = new Date()) {
  const pad = n => String(n).padStart(2, '0');
  return `报价版本 ${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function versionLineLabel(line) {
  return [lineScope(line), line.name || '未命名'].filter(Boolean).join('｜');
}

export function versionChangeValue(value, field, currency) {
  if (field === 'unitPrice' || field === 'amount') return formatCurrency(value, currency);
  return typeof value === 'number' ? value.toLocaleString('zh-CN', { maximumFractionDigits: 3 }) : value || '未填写';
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
  copy.versionOriginLineId = line.versionOriginLineId || line.id || copy.id;
  if (costLine) {
    for (const field of COST_LINE_FIELDS) {
      if (Object.hasOwn(costLine, field)) copy[field] = cloneValue(costLine[field]);
    }
    if (hasCostPrice(copy)) copy.costAmount = calculateCostAmount(copy);
  }
  return copy;
}

function matchLegacyCostLines(versionLines, currentLines) {
  const { pairs } = matchVersionLines(versionLines, currentLines);
  return new Map([...pairs].filter(([versionLine, currentLine]) => {
    const identity = costLineIdentity(versionLine);
    return identity && identity === costLineIdentity(currentLine);
  }));
}

function matchVersionLines(leftLines, rightLines) {
  const unmatchedLeft = new Set(leftLines);
  const unmatchedRight = new Set(rightLines);
  const pairs = new Map();
  const matchUnique = (identity, accept = () => true) => {
    const leftIndex = indexIdentities(unmatchedLeft, identity);
    const rightIndex = indexIdentities(unmatchedRight, identity);
    for (const [key, left] of leftIndex) {
      const right = rightIndex.get(key);
      if (!key || left.length !== 1 || right?.length !== 1 || !accept(left[0], right[0])) continue;
      pairs.set(left[0], right[0]);
      unmatchedLeft.delete(left[0]);
      unmatchedRight.delete(right[0]);
    }
  };
  matchUnique(line => line.id);
  matchUnique(line => line.versionOriginLineId || line.id);
  matchUnique(legacyLineIdentity, (left, right) => !left.versionOriginLineId || !right.versionOriginLineId);
  return { pairs, unmatchedLeft, unmatchedRight };
}

function legacyLineIdentity(line) {
  const identity = costLineIdentity(line);
  if (!identity || !lineText(line.code)) return '';
  const sectionPath = Array.isArray(line.sourceSectionPath) ? line.sourceSectionPath.map(lineText) : [];
  return JSON.stringify([identity, lineText(line.sourceSheetName), lineText(line.sourceUnitName),
    lineText(line.sourceSectionCode), lineText(line.sourceSectionName), sectionPath]);
}

function costLineIdentity(line) {
  const unit = costUnitIdentity(line.unit);
  if (!lineText(line.name) || !unit) return '';
  return JSON.stringify([lineText(line.code), lineText(line.name), lineText(line.feature), unit, lineText(line.lineType),
    lineText(line.quotaItemId), lineText(line.resourceItemId)]);
}

function lineText(value) {
  return String(value ?? '').trim();
}

function lineScope(line) {
  const path = Array.isArray(line.sourceSectionPath) ? line.sourceSectionPath.map(lineText).filter(Boolean) : [];
  const section = path.length ? path : [[line.sourceSectionCode, line.sourceSectionName].map(lineText).filter(Boolean).join(' ')];
  return [...new Set([lineText(line.sourceUnitName), ...section].filter(Boolean))].join(' / ');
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

function diffLine(left, right) {
  const checks = [
    ['code', '清单编码', line => lineText(line.code)],
    ['name', '清单名称', line => lineText(line.name)],
    ['feature', '项目特征', line => lineText(line.feature)],
    ['unit', '计量单位', line => lineText(line.unit)],
    ['scope', '单位工程 / 分部', lineScope],
    ['qty', '工程量'],
    ['unitPrice', '综合单价'],
    ['factor', '系数'],
    ['amount', '合价', storedLineAmount],
  ];
  return checks.map(([field, label, read = line => Number(line[field] || 0)]) =>
    ({ field, label, before: read(left), after: read(right) }))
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

function snapshotQuoteProject(project) {
  return Object.fromEntries(QUOTE_PROJECT_FIELDS.map(field => [field, cloneValue(project[field] ?? '')]));
}
