import { categoryGuess } from '../utils/stats.js?v=6.15';
import { buildImportColumnMapping } from './importMappingService.js?v=6.15&build=20261127r1';
import { getImportSchema, hasImportNumber, importCurrencyMarkers, normalizeImportNumber, normalizeImportValue } from './importSchemaService.js?v=6.15&build=20261127r1';
import { boqService } from './boqService.js?v=6.15';
import { boqLibraryService } from './boqLibraryService.js?v=6.15&build=20261127r1';
import { quotaService } from './quotaService.js?v=6.15&build=20261117c';
import { resourceImportService } from './resourceImportService.js?v=6.15&build=20261127r1';
import { importWorkspace } from '../data/importRepository.js?v=6.15';
import { getDataProfile } from '../data/storage.js?v=6.15';
import { commitBatch, recoverBatch } from './importBatchService.js?v=6.15';
import { groupBundleRows, importBoqQuotaBundle, normalizeBundleLayer } from './boqQuotaBundleImportService.js?v=6.15&build=20261127r1';
import { calculateAmount, hasMissingPrice } from '../utils/costing.js?v=6.15';
import { QUOTA_COST_FIELDS } from '../utils/quotaBreakdown.js?v=6.15';
import { parseQuotaUnit } from '../utils/quotaPricing.js?v=6.15';
import { readBoqLibrarySnapshot } from '../data/boqLibraryWorkbook.js?v=6.15';

import { indexIdentities, quotaIdentity, quotaFileIdentity, quotaMatchesQualifiers, quotaImportCurrency, libraryIdentity } from './importIdentity.js?v=6.15';

export function defaultProjectBoqAmountRule(regions = []) {
  return regions.some(region => region.quoteWorkbook) ? 'sourceAmount' : 'calculated';
}

export function analyzeImport(regions = [], {
  targetType = 'project_boq', mappings = {}, fixedValues = {}, amountRule, selectedRegionIds = null,
} = {}) {
  const schema = getImportSchema(targetType);
  const resourceImport = targetType === 'material' || targetType === 'equipment';
  const bundleImport = targetType === 'boq_quota_bundle';
  const quotaImport = bundleImport || targetType === 'quota';
  const verifyNumbers = quotaImport || targetType === 'project_boq';
  const selected = new Set(selectedRegionIds || regions.map(region => region.id));
  const selectedRegions = regions.filter(region => selected.has(region.id));
  const resolvedAmountRule = amountRule ?? (targetType === 'project_boq' ? defaultProjectBoqAmountRule(selectedRegions) : 'calculated');
  const analyzedRegions = [];
  const outputRows = [];
  const skippedRows = [];
  const hierarchyRows = [];

  selectedRegions.forEach(region => {
    const regionKind = detectProjectBoqRegionKind(region, targetType);
    const quoteWorkbook = targetType === 'project_boq' ? region.quoteWorkbook : null;
    const quoteColumns = quoteWorkbook
      ? Object.fromEntries(region.columns.map(column => [column.leaf, column.id])) : null;
    const requiredFields = schema.fields.filter(field => isImportFieldRequired(field, targetType, region));
    const automatic = buildImportColumnMapping(region.columns, region.rows, targetType);
    const configured = mappings[region.signature] || mappings[region.id] || {};
    const mapping = { ...automatic.mapping, ...configured };
    const regionFixed = fixedValues[region.signature] || fixedValues[region.id] || {};
    const fieldState = Object.fromEntries(schema.fields.map(field => [field.key, {
      ...automatic.fields[field.key],
      source: mapping[field.key] || '',
      sourceType: regionFixed[field.key] !== undefined ? 'fixed' : mapping[field.key] ? 'column' : 'none',
      fixedValue: regionFixed[field.key] ?? '',
    }]));
    const moneyHeaders = new Map(schema.fields.filter(field => field.kind === 'money').map(field => {
      const state = fieldState[field.key];
      const label = region.columns.find(column => column.id === state.source)?.displayName;
      return [field.key, state.sourceType === 'column' ? importCurrencyMarkers(label) : []];
    }));
    const inheritedContext = {};
    const hierarchyContext = {
      unitName: detectSourceUnitName(region),
      sectionCode: '',
      sectionName: '',
      sectionRowNumber: null,
    };
    const orderedRows = [...region.rows, ...region.skippedRows].sort((a, b) => a.sourceRow - b.sourceRow);
    orderedRows.forEach(sourceRow => {
      schema.fields.filter(field => field.inheritContext).forEach(field => {
        const source = fieldState[field.key]?.source;
        const raw = source ? sourceRow.values[source] : '';
        if (raw !== '' && raw !== null && raw !== undefined) inheritedContext[field.key] = raw;
      });
      const bundleDetail = bundleImport && fieldState.layer.sourceType === 'column'
        && ['section', 'repeated_header', 'invalid'].includes(sourceRow.kind)
        && normalizeBundleLayer(readMappedValue(sourceRow, fieldState.layer)) !== 'structure';
      if (sourceRow.kind !== 'detail' && !bundleDetail) skippedRows.push({ ...sourceRow, regionId: region.id, sheetName: region.sheetName });
      if (sourceRow.kind === 'section' && !bundleDetail) {
        const section = readSourceSection(sourceRow, fieldState);
        if (section.name) {
          hierarchyContext.sectionCode = section.code;
          hierarchyContext.sectionName = section.name;
          hierarchyContext.sectionRowNumber = sourceRow.sourceRowNumber;
          hierarchyRows.push({
            kind: 'section', regionId: region.id, sheetName: region.sheetName,
            sourceRowNumber: sourceRow.sourceRowNumber, unitName: hierarchyContext.unitName, ...section,
          });
        }
        return;
      }
      if (sourceRow.kind === 'subtotal') {
        hierarchyRows.push({
          kind: 'subtotal', regionId: region.id, sheetName: region.sheetName,
          sourceRowNumber: sourceRow.sourceRowNumber, unitName: hierarchyContext.unitName,
          sectionCode: hierarchyContext.sectionCode, sectionName: hierarchyContext.sectionName,
          sourceAmount: readMappedValue(sourceRow, fieldState.amount),
        });
        if (quoteWorkbook) Object.assign(hierarchyContext, { sectionCode: '', sectionName: '', sectionRowNumber: null });
        return;
      }
      if (sourceRow.kind !== 'detail' && !bundleDetail) return;
      const values = {};
      const provided = {};
      const currencies = new Set();
      if (quoteWorkbook) currencies.add(quoteWorkbook.currency);
      schema.fields.forEach(field => {
        const state = fieldState[field.key];
        if ((resourceImport || quotaImport) && state.sourceType === 'none') return;
        let raw = state.sourceType === 'fixed' ? state.fixedValue : state.source ? sourceRow.values[state.source] : '';
        if (field.inheritContext && (raw === '' || raw === null || raw === undefined)) raw = inheritedContext[field.key] ?? '';
        const numeric = verifyNumbers && ['number', 'money'].includes(field.kind);
        if (verifyNumbers && field.kind === 'money') {
          for (const code of [...moneyHeaders.get(field.key), ...importCurrencyMarkers(raw)]) currencies.add(code);
        }
        provided[field.key] = resourceImport && field.key === 'unitPrice'
          ? hasResourceImportPrice(raw)
          : numeric ? hasImportNumber(raw) : raw !== '' && raw !== null && raw !== undefined;
        if (quotaImport && !provided[field.key]) return;
        const input = resourceImport && field.key === 'taxRate' ? String(raw ?? '') : raw;
        values[field.key] = numeric
          ? normalizeImportNumber(input, { fallback: null, allowPercent: false })
          : normalizeImportValue(input, field.kind);
      });
      const normalized = normalizeTargetRow(values, targetType, resolvedAmountRule, { regionKind, provided, currencies });
      if (targetType === 'project_boq') {
        const scope = quoteColumns ? readQuoteScope(sourceRow, quoteColumns, hierarchyContext) : hierarchyContext;
        const sectionName = quoteColumns ? scope.sectionName : scope.sectionName || normalized.sourceSectionName || '';
        Object.assign(normalized, {
          sourceSheetName: region.sheetName || '',
          sourceDocumentTitle: region.title || '',
          sourceUnitName: scope.unitName,
          sourceSectionCode: scope.sectionCode,
          sourceSectionName: sectionName,
          sourceSectionPath: [scope.unitName, sectionName].filter(Boolean),
          sourceSectionRowNumber: scope.sectionRowNumber,
          sourceRowNumber: sourceRow.sourceRowNumber,
        });
      }
      const rowIssues = validateTargetRow(normalized, requiredFields, { targetType, regionKind });
      const record = {
        id: `${region.id}:R${sourceRow.sourceRowNumber}`,
        targetType,
        regionId: region.id,
        sheetName: region.sheetName,
        sourceRow: sourceRow.sourceRow,
        sourceRowNumber: sourceRow.sourceRowNumber,
        sourceRowNumbers: [sourceRow.sourceRowNumber, ...(sourceRow.continuationRows || [])],
        source: sourceRow,
        data: normalized,
        issues: rowIssues,
        importable: !rowIssues.some(issue => issue.severity === 'error'),
      };
      outputRows.push(record);
    });
    analyzedRegions.push({ ...region, mapping, fieldState, regionKind });
  });
  const duplicateCount = blockDuplicateImportRows(outputRows, targetType);
  if (bundleImport) {
    const { orphans } = groupBundleRows(bundleDomainRows(outputRows));
    const orphanIds = new Set(orphans.map(row => row.id));
    for (const row of outputRows) {
      if (!orphanIds.has(row.id)) continue;
      row.issues.push({ code: 'missing_bundle_parent', severity: 'error', message: '本数据区上方没有可关联的有效清单' });
      row.importable = false;
    }
  }
  const issues = collectRowIssues(outputRows);
  return {
    targetType,
    schema,
    amountRule: resolvedAmountRule,
    regions: analyzedRegions,
    rows: outputRows,
    hierarchyRows,
    skippedRows,
    issues,
    counts: {
      regions: analyzedRegions.length,
      skipped: skippedRows.length,
      ...summarizeRows(outputRows, issues),
      duplicates: duplicateCount,
    },
  };
}

export async function reviewResourceImport(preview, repos) {
  const eligibleRows = preview.rows.filter(row => row.importable);
  if (!eligibleRows.length) return preview;
  const check = await resourceImportService.preview(eligibleRows.map(row => resourceRowForDomain(row.data)), preview.targetType, repos);
  let index = 0;
  const rows = preview.rows.map(row => {
    if (!row.importable) return row;
    const resourceRow = check.rows[index++];
    const errors = resourceRow.errors.map(message => ({ code: 'resource_identity', severity: 'error', message }));
    const priceIssues = errors.length ? [] : resourceRow.priceReview.map(message => ({ code: 'resource_price_pending', severity: 'warning', message }));
    return {
      ...row,
      importable: !errors.length,
      resourceAction: resourceRow.action, baseImportable: true,
      issues: [...row.issues, ...errors, ...priceIssues],
    };
  });
  const issues = collectRowIssues(rows);
  return {
    ...preview,
    rows,
    issues,
    counts: {
      ...preview.counts,
      ...summarizeRows(rows, issues),
      pending: rows.filter(row => row.issues.some(issue => issue.code === 'resource_price_pending')).length,
    },
  };
}

function collectRowIssues(rows) {
  return rows.flatMap(row => row.issues.map(issue => ({
    ...issue, rowId: row.id, sheetName: row.sheetName, sourceRowNumber: row.sourceRowNumber, sourceRowNumbers: row.sourceRowNumbers,
  })));
}

function summarizeRows(rows, issues) {
  const valid = rows.filter(row => row.importable).length;
  const warnings = issues.filter(issue => issue.severity === 'warning').length;
  return { total: rows.length, valid, invalid: rows.length - valid, warnings, errors: issues.length - warnings };
}

export function commitImport(preview, options) {
  return commitBatch(planImport, preview, options);
}

export function recoverImportBatch(id, phase, options) {
  return recoverBatch(planImport, id, phase, options);
}

export async function planImport(input, options = {}) {
  const profile = options.profile || getDataProfile();
  const workspace = importWorkspace(profile);
  const { repos } = workspace;
  let preview = input;
  if (!preview?.targetType || !Array.isArray(preview.rows)) throw new Error('导入预览无效');
  const resource = ['material', 'equipment'].includes(preview.targetType);
  if (resource) {
    const rows = input.rows.map(row => row.baseImportable ? { ...row, importable: true,
      issues: row.issues.filter(issue => !['resource_identity', 'resource_price_pending'].includes(issue.code)) } : row);
    preview = await reviewResourceImport({ ...input, rows }, repos);
  }
  const validRows = preview.rows.filter(row => row.importable).map(row => ({
    ...row.data, rowId: row.id, regionId: row.regionId, sheetName: row.sheetName, sourceRowNumber: row.sourceRowNumber, sourceRowNumbers: row.sourceRowNumbers,
  }));
  const sourceName = String(options.sourceName || '表格导入');
  const batchId = options.batchId;
  const updateExisting = preview.targetType === 'boq_quota_bundle' ? options.updateExisting === true : options.updateExisting !== false;
  const domainOptions = { repos, choices: options.choices || {}, updateExisting, sourceName, batchId };
  let domainResult = { rows: [], success: 0 };
  const warnings = [];
  if (validRows.length) {
    switch (preview.targetType) {
      case 'boq_quota_bundle':
        domainResult = await importBoqQuotaBundle(bundleDomainRows(preview.rows), { ...domainOptions, updateQuotaPrices: updateExisting });
        break;
      case 'project_boq':
        if (!options.projectId) throw new Error('请选择导入项目');
        domainResult = await boqService.importLines(options.projectId, validRows.map(({ rowId, ...row }) => ({ ...row, sourceName })),
          { mode: options.mode, amountRule: preview.amountRule, batchId, repos });
        break;
      case 'boq_library':
        domainResult = await boqLibraryService.importRows(validRows, domainOptions);
        break;
      case 'quota':
        domainResult = await quotaService.importRows(validRows, domainOptions);
        break;
      case 'material':
      case 'equipment': {
        const check = await resourceImportService.preview(validRows.map(resourceRowForDomain), preview.targetType, repos);
        domainResult = await resourceImportService.commit(check, domainOptions);
        if (domainResult.counts.pricesPending) warnings.push(`${domainResult.counts.pricesPending} 条价格缺少依据，已标记为待确认`);
        break;
      }
      default: throw new Error('不支持的导入目标');
    }
  }
  warnings.push(...(domainResult.warnings || []));
  const rows = mergeCommitRows(preview.rows, domainResult, preview.targetType);
  const committed = rows.filter(row => ['created', 'updated'].includes(row.status) || row.priceStatus === 'created').length;
  const pending = resource ? rows.filter(row => row.priceStatus === 'pending').length
    : preview.targetType === 'quota' ? domainResult.missingPrice || 0
    : preview.rows.filter(row => row.importable && preview.targetType === 'project_boq' && row.data.priceMissing).length;
  const counts = { ...preview.counts, total: rows.length, committed, invalid: rows.length - validRows.length,
    attempted: validRows.length, notWritten: rows.length - committed, pending,
    added: rows.filter(row => row.status === 'created').length,
    updated: rows.filter(row => row.status === 'updated').length,
    duplicate: rows.filter(row => row.status === 'skipped').length,
    conflict: rows.filter(row => ['conflict', 'error'].includes(row.status)).length };
  const needsReview = warnings.length > 0 || counts.notWritten > 0 || counts.pending > 0;
  const { rows: domainRows, lines, replacedIds, ...summary } = domainResult;
  const report = { targetType: preview.targetType, sourceName, outcome: needsReview ? 'success_with_warnings' : 'success',
    projectId: options.projectId || '', mode: options.mode || 'append', amountRule: preview.amountRule, updateExisting: domainOptions.updateExisting,
    regions: (preview.regions || []).map(r => ({ id: r.id, sheetName: r.sheetName,
      label: `表头第 ${r.headerStart + (r.rowOffset || 0) + 1}–${r.headerEnd + (r.rowOffset || 0) + 1} 行` })),
    counts, rows, warnings, domainResult: summary };
  // Newly allocated IDs change on each rehearsal. Keep the identities of existing targets
  // and the before/after values the user is accepting.
  const originalIds = new Set(Object.values(workspace.before).flatMap(records => records.map(record => record.id)));
  const replaced = replacedIds?.length ? new Set(replacedIds) : null;
  const basis = { profile, targetType: report.targetType, projectId: report.projectId, mode: report.mode, amountRule: report.amountRule,
    updateExisting: report.updateExisting, previousTotal: summary.previousTotal, totalCost: summary.totalCost,
    inputs: preview.rows.map(row => row.data),
    removed: replaced ? workspace.before.project_boq.filter(line => replaced.has(line.id)) : [],
    rows: rows.map(({ targetId, relationId, priceId, id, ...row }) => [id, originalIds.has(targetId) ? targetId : '', originalIds.has(priceId) ? priceId : '', row]) };
  const bytes = new TextEncoder().encode(JSON.stringify(basis));
  const signature = !globalThis.crypto?.subtle ? JSON.stringify(basis) : Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), byte => byte.toString(16).padStart(2, '0')).join('');
  return { preview, report, workspace, signature };
}

function blockDuplicateImportRows(rows, targetType) {
  const firstByIdentity = new Map();
  const quotas = rows.filter(row => row.importable && (targetType === 'quota' || (targetType === 'boq_quota_bundle' && row.data.rowKind === 'quota')));
  const quotaGroups = indexIdentities(quotas, row => quotaIdentity(row.data));
  let duplicates = 0;
  for (const group of quotaGroups.values()) {
    if (group.length === 1) continue;
    const variants = new Map(group.map(row => [quotaFileIdentity(row.data), row]));
    if (variants.size === 1) continue;
    const candidates = [...variants];
    for (const row of group) {
      const key = quotaFileIdentity(row.data);
      if (row.data.code && row.data.applicableRegion && row.data.edition) continue;
      const other = candidates.find(([otherKey, candidate]) => key !== otherKey && quotaMatchesQualifiers(candidate.data, row.data));
      if (!other) continue;
      row.issues.push({ code: 'ambiguous_quota_in_file', severity: 'error', rowId: row.id, sheetName: row.sheetName, sourceRowNumber: row.sourceRowNumber,
        message: `与 ${other[1].sheetName} 第 ${other[1].sourceRowNumber} 行可能是同一定额，请补全编码、地区或版本` });
      row.importable = false;
      duplicates++;
    }
  }
  rows.forEach(row => {
    if (!row.importable) return;
    const identity = importIdentity(row.data, targetType);
    if (!identity) return;
    const first = firstByIdentity.get(identity);
    if (!first) {
      firstByIdentity.set(identity, row);
      return;
    }
    const issue = {
      code: 'duplicate_in_file', severity: 'error',
      message: `与 ${first.sheetName} 第 ${first.sourceRowNumber} 行身份重复，请保留其中一行后再导入`,
      rowId: row.id, sheetName: row.sheetName, sourceRowNumber: row.sourceRowNumber, sourceRowNumbers: row.sourceRowNumbers,
    };
    row.issues.push(issue);
    row.importable = false;
    duplicates += 1;
  });
  return duplicates;
}

function importIdentity(data = {}, targetType = '') {
  if (targetType === 'quota') return quotaFileIdentity(data);
  if (targetType === 'boq_library' || (targetType === 'boq_quota_bundle' && data.rowKind === 'boq')) return libraryIdentity(data);
  return '';
}

function bundleDomainRows(rows) {
  return rows.map(row => ({
    ...row.data, id: row.id, regionId: row.regionId, sheetName: row.sheetName,
    sourceRowNumber: row.sourceRowNumber, importable: row.importable,
  }));
}

export function mergeCommitRows(previewRows = [], domainResult = {}, targetType = '') {
  let domainIndex = 0;
  const domainRows = new Map((domainResult.rows || []).map(row => [Number(row.index), row]));
  return previewRows.map(row => {
    const source = { id: row.id, regionId: row.regionId, sheetName: row.sheetName, sourceRowNumber: row.sourceRowNumber,
      sourceRowNumbers: row.sourceRowNumbers || [row.sourceRowNumber], name: row.data?.name || '', code: row.data?.code || '' };
    if (!row.importable) return { ...source, status: row.resourceAction === 'conflict' ? 'error' : 'invalid', issues: row.issues || [] };
    const result = domainRows.get(domainIndex++);
    const { errors, index, resourceId, ...action } = result || {};
    const issues = (row.issues || []).filter(issue => issue.code !== 'resource_price_pending');
    return { ...source, ...action, targetId: action.targetId || resourceId || '', status: action.status || 'uncertain',
      issues: [...issues, ...(action.issues || []), ...(errors || []).map(message => ({ severity: action.priceStatus === 'pending' ? 'warning' : 'error', message }))] };
  });
}

function normalizeTargetRow(values, targetType, amountRule, context = {}) {
  if (context.provided.currency) context.currencies.add(quotaImportCurrency(values.currency));
  if (context.currencies.size) {
    const [currency] = context.currencies;
    if (context.currencies.size !== 1 || !currency || !quotaImportCurrency(currency)) values.invalidCurrency = true;
    else values.currency = currency;
  }
  if (targetType === 'quota' || targetType === 'boq_quota_bundle') {
    const breakdown = {};
    for (const [key, label] of Object.entries(QUOTA_COST_FIELDS)) {
      if (context.provided[key]) breakdown[label] = values[key];
    }
    values = { ...values, breakdown };
    const parsed = parseQuotaUnit(values.unit);
    if (values.unitBase > 0 && parsed.unitBase === 1 && values.unitBase !== 1) values.unit = String(values.unitBase) + parsed.normalizedUnit;
    const conflictingBase = parsed.unitBase !== 1 && parsed.unitBase !== values.unitBase;
    if (!parsed.unitBase || (context.provided.unitBase && (!(values.unitBase > 0) || !parsed.normalizedUnit || conflictingBase))) values.invalidUnitBase = true;
    if (Object.entries(QUOTA_COST_FIELDS).some(([key]) => context.provided[key] && values[key] === null)) values.invalidBreakdown = true;
  }
  if (targetType === 'boq_quota_bundle') {
    return {
      ...values, layer: values.layer || '', rowKind: normalizeBundleLayer(values.layer), qty: Number(values.qty || 0),
      unitPrice: Number(values.unitPrice || 0), amount: values.amount ?? null,
      qtyProvided: Boolean(context.provided?.qty), invalidQty: context.provided?.qty && values.qty === null,
      unitPriceProvided: Boolean(context.provided?.unitPrice), invalidUnitPrice: context.provided?.unitPrice && values.unitPrice === null,
      invalidPrice: context.provided.amount && values.amount === null,
    };
  }
  if (targetType === 'project_boq') {
    const split = splitNameFeature(values.name, values.feature);
    const currency = { ...(values.currency ? { sourceCurrency: values.currency } : {}), invalidCurrency: values.invalidCurrency };
    if (context.regionKind === 'other_charge_summary') {
      const sourceAmount = Number(values.amount || 0);
      return {
        ...currency, code: values.code || '', name: split.name, feature: split.feature, unit: '项', qty: 1, factor: 1,
        unitPrice: sourceAmount, amount: sourceAmount, amountRule, sourceAmount: values.amount, priceMissing: !(sourceAmount > 0),
        lineType: 'other_charge', sourceTableKind: 'other_charge_summary',
        chargeType: classifyOtherCharge(split.name), sourceAmountProvided: values.amount !== null, invalidPrice: context.provided.amount && values.amount === null,
        process: values.process || '', structureGroup: 'other', sourceSectionName: '其他项目费',
      };
    }
    const qty = Number(values.qty || 0);
    const sourcePrice = Number(values.unitPrice || 0);
    const sourceAmount = values.amount;
    const unitPrice = amountRule === 'deriveUnitPrice' && !sourcePrice && qty > 0 && sourceAmount > 0 ? sourceAmount / qty : sourcePrice;
    return {
      ...currency, code: values.code || '', name: split.name, feature: split.feature, unit: values.unit || '', qty, factor: 1, unitPrice,
      amountRule, sourceAmount, sourceAmountProvided: sourceAmount !== null,
      invalidPrice: ['unitPrice', 'amount', 'laborAmount', 'machineAmount', 'provisionalAmount'].some(key => context.provided[key] && values[key] === null),
      amount: amountRule === 'sourceAmount' && sourceAmount !== null ? sourceAmount : calculateAmount(qty, unitPrice, 1),
      laborAmount: Number(values.laborAmount || 0), machineAmount: Number(values.machineAmount || 0),
      provisionalAmount: Number(values.provisionalAmount || 0),
      priceMissing: hasMissingPrice(unitPrice), process: values.process || '', structureGroup: values.costCategory || categoryGuess(split.name),
    };
  }
  if (targetType === 'boq_library') {
    const split = splitNameFeature(values.name, values.feature);
    const { quotaRelationData, ...fields } = values;
    const snapshots = readBoqLibrarySnapshot(quotaRelationData);
    return { ...fields, name: split.name, feature: split.feature, defaultQty: Number(values.defaultQty || 0),
      ...(snapshots === null ? { invalidSnapshot: true } : snapshots ? { quotaRelations: snapshots } : {}) };
  }
  if (targetType === 'quota') {
    const { priceTotal, useBreakdown, tags, ...data } = values;
    for (const key of Object.keys(QUOTA_COST_FIELDS)) delete data[key];
    return { ...data, name: data.name || '', priceTotal: priceTotal ?? 0, priceProvided: Boolean(context.provided.priceTotal), priceMissing: !context.provided.priceTotal,
      invalidPrice: Boolean(context.provided.priceTotal && priceTotal === null),
      ...(useBreakdown === undefined ? {} : { useBreakdown: ['是','true','1','启用'].includes(String(useBreakdown).trim().toLowerCase()) }),
      ...(tags === undefined ? {} : { tags: String(tags).split(/[,，;；]/).map(tag => tag.trim()).filter(Boolean) }) };
  }
  return { ...values, resourceType: targetType, unitPriceProvided: Boolean(context.provided?.unitPrice) };
}

function validateTargetRow(row, requiredFields, { targetType, regionKind }) {
  const issues = [];
  if (row.invalidSnapshot) issues.push({ code: 'invalid_quota_snapshot', severity: 'error', message: '清单计价快照缺失或损坏，请重新导出原清单后导入' });
  if (row.invalidCurrency) issues.push({ code: 'invalid_currency', severity: 'error', message: '表头、金额和币种列的标注冲突，或币种不受支持，请核对原表' });
  if (row.invalidQty) issues.push({ code: 'invalid_quota_qty', severity: 'error', message: '套用工程量不是有效数字，请核对原表' });
  if (row.invalidUnitBase) issues.push({ code: 'unit_base', severity: 'error', message: '请核对计价基数和单位' });
  if (row.invalidPrice || row.invalidBreakdown || (targetType === 'boq_quota_bundle' && row.unitPriceProvided && row.invalidUnitPrice)) issues.push({ code: 'invalid_price', severity: 'error', message: '金额须为单个数值，区间或待询价说明请回原表核对' });
  requiredFields.forEach(field => {
    if (row[field.key] === '' || row[field.key] === null || row[field.key] === undefined || ((field.kind === 'number' || field.kind === 'money') && !Number.isFinite(Number(row[field.key])))) {
      issues.push({ code: `missing_${field.key}`, severity: 'error', message: `缺少必填字段「${field.label}」` });
    }
  });
  if (regionKind === 'other_charge_summary' && !row.sourceAmountProvided) issues.push({ code: 'missing_amount', severity: 'error', message: '汇总费用缺少金额' });
  if (targetType === 'project_boq' && regionKind !== 'other_charge_summary' && !(row.qty > 0)) issues.push({ code: 'invalid_qty', severity: 'error', message: '工程量必须大于 0' });
  if (targetType === 'project_boq' && regionKind !== 'other_charge_summary' && row.priceMissing) issues.push({ code: 'missing_price', severity: 'warning', message: '综合单价为空或 0' });
  if (targetType === 'boq_quota_bundle' && row.rowKind === 'structure') issues.push({ code: 'unknown_layer', severity: 'error', message: '层级必须是“清单”或“定额”' });
  return issues;
}

export function detectProjectBoqRegionKind(region = {}, targetType = 'project_boq') {
  if (targetType !== 'project_boq' || region.quoteWorkbook) return 'detail_boq';
  const headerText = [
    region.sheetName, region.title,
    ...(region.columns || []).flatMap(column => [column.displayName, column.leaf, ...(column.path || [])]),
    ...(region.matrix || []).slice(0, Math.max(0, Number(region.dataStart || 0))).flat(),
  ].map(value => String(value || '').replace(/\s+/g, '')).filter(Boolean).join('|');
  if (/(?:其他项目(?:清单|费).*(?:计价)?汇总|暂列金额.*计日工.*总承包服务费)/.test(headerText)) return 'other_charge_summary';
  return 'detail_boq';
}

export function isImportFieldRequired(field = {}, targetType = '', region = {}) {
  if (targetType === 'project_boq' && detectProjectBoqRegionKind(region, targetType) === 'other_charge_summary') {
    return field.key === 'name' || field.key === 'amount';
  }
  return Boolean(field.required);
}

function classifyOtherCharge(name = '') {
  const text = String(name || '');
  if (/暂列金额/.test(text)) return 'provisional_sum';
  if (/专业工程暂估|暂估价/.test(text)) return 'professional_provisional';
  if (/计日工/.test(text)) return 'daywork';
  if (/总承包服务/.test(text)) return 'main_contractor_service';
  return 'other';
}

function splitNameFeature(name, feature) {
  const nameText = String(name || '').replace(/\r\n?/g, '\n').trim();
  const featureText = String(feature || '').replace(/\r\n?/g, '\n').trim();
  const lines = nameText.split('\n').map(value => value.trim()).filter(Boolean);
  return { name: lines[0] || '', feature: featureText || lines.slice(1).join('\n') };
}

function detectSourceUnitName(region = {}) {
  const values = (region.matrix || []).slice(0, Math.max(0, Number(region.dataStart || 0)))
    .flatMap(row => Array.isArray(row) ? row : [])
    .map(value => String(value ?? '').trim())
    .filter(Boolean);
  for (const value of values) {
    const match = value.match(/(?:工程名称|单位工程名称)\s*[:：]\s*(.+)$/);
    if (match?.[1]) return match[1].trim();
  }
  return '';
}

function readSourceSection(sourceRow, fieldState) {
  const mappedCode = readMappedValue(sourceRow, fieldState.code);
  const mappedName = readMappedValue(sourceRow, fieldState.name);
  const fallback = (sourceRow.raw || []).map(value => String(value ?? '').trim()).filter(Boolean);
  const code = String(mappedCode || (fallback.length > 1 && /^\w[\w.-]*$/.test(fallback[0]) ? fallback[0] : '')).trim();
  const name = String(mappedName || fallback.find(value => value !== code) || '').trim();
  return { code, name };
}

function readQuoteScope(sourceRow, columns, context) {
  const read = label => String(sourceRow.values[columns[label]] ?? '').trim();
  const unitName = read('单位工程');
  // Earlier quote exports put the unit and section together in the heading.
  const joinedName = context.sectionName;
  const prefix = `${unitName} / `;
  const legacyName = joinedName === unitName ? '' : unitName && joinedName.startsWith(prefix)
    ? joinedName.slice(prefix.length) : joinedName;
  const sectionCode = columns['分部编码'] ? read('分部编码') : context.sectionCode;
  const sectionName = columns['分部名称'] ? read('分部名称') : legacyName;
  return { unitName, sectionCode, sectionName, sectionRowNumber: unitName || sectionCode || sectionName ? context.sectionRowNumber : null };
}

function readMappedValue(sourceRow, field = {}) {
  if (!field?.source) return '';
  return sourceRow.values?.[field.source] ?? '';
}

function resourceRowForDomain(row) {
  const { unitPriceProvided, ...fields } = row;
  const hasPrice = unitPriceProvided ?? hasResourceImportPrice(fields.unitPrice);
  return {
    ...fields,
    unitPrice: hasPrice ? fields.unitPrice : '',
    taxRate: Number(fields.taxRate || 0) * 100,
  };
}

function hasResourceImportPrice(value) {
  return value != null && !/^(?:-{1,2}|—|无|n\/?a)?$/i.test(String(value).trim());
}
