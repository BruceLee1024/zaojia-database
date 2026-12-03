// Excel 解析与导出
// 兼容两种表头:
//   A) 定额库：清单名称/项目特征/工作内容/工程量计算规则/单位/综合单价/综合单价组成
//   B] 工程量清单：序号/项目编码/项目名称/项目特征/计量单位/工程数量/综合单价/合价
import { normalizeCurrency } from '../utils/currency.js?v=6.15';
import { categoryGuess } from '../utils/stats.js?v=6.15';
import { quotaPrice, quotaStatus } from '../utils/quotaPricing.js?v=6.15';
import { calculateAmount, storedLineAmount } from '../utils/costing.js?v=6.15';
import { normalizeImportHeader } from '../services/importMappingService.js?v=6.15&build=20261127r1';
import { getImportSchema, hasImportNumber, importCurrencyMarkers, normalizeImportNumber, stripImportCurrency } from '../services/importSchemaService.js?v=6.15&build=20261127r1';
import { calculateCostAmount, COST_SOURCE_OPTIONS, hasCostPrice } from '../services/costEstimationService.js?v=6.15';
import { quotaImportCurrency } from '../services/importIdentity.js?v=6.15';
import { BOQ_SNAPSHOT_COLUMN, BOQ_SNAPSHOT_SHEET, packBoqLibrarySnapshots, unpackBoqLibrarySnapshots } from './boqLibraryWorkbook.js?v=6.15';
import { detectImportRegions } from './importEngine.js?v=6.15&build=20261127r1';
import { ensureXlsx } from '../utils/vendorLoader.js?v=6.15&build=20261117b';

const HEADER_QUOTA  = ['清单名称', '项目特征', '工作内容', '工程量计算规则', '单位', '综合单价', '综合单价组成'];
const HEADER_BOQ    = ['序号', '项目编码', '项目名称', '项目特征', '计量单位', '工程数量', '综合单价', '合价'];
const QUOTE_DETAIL_SHEET = '工程量清单';
const QUOTE_INFO_SHEET = '报价信息';
const QUOTE_FORMAT = '造价数据库报价单 1';
const QUOTE_SOURCE_HEADERS = ['币种', '单位工程', '原始资料', '原始工作表', '原表行', '导入批次', '计价依据'];
const QUOTE_SECTION_HEADERS = ['分部编码', '分部名称'];
const QUOTA_BREAKDOWN_HEADERS = ['人工', '材料', '设备', '机械', '管理费', '利润', '风险'];
export const QUOTA_EXPORT_HEADERS = [
  '专业', '分类', '定额编码', '清单名称', '项目特征', '工作内容', '工程量计算规则', '单位', '综合单价',
  '启用人材机拆分', ...QUOTA_BREAKDOWN_HEADERS, '关键词标签', '定额来源', '适用地区', '定额版本', '调价依据', '分项依据', '币种',
];

function firstValue(row, keys) {
  for (const key of keys) {
    if (row[key] !== undefined && row[key] !== null && row[key] !== '') return row[key];
  }
  return '';
}

function splitNameFeature(row) {
  const explicitName = firstValue(row, ['项目名称', '清单名称', '名称']);
  const explicitFeature = firstValue(row, ['项目特征']);
  const combined = firstValue(row, ['项目名称\n项目特征', '项目名称 项目特征', '清单名称\n项目特征']);
  if (explicitName) {
    const combinedText = String(combined || '');
    const lines = combinedText.split(/\r?\n/).filter(Boolean);
    const rest = lines[0] && lines[0].trim() === String(explicitName).trim() ? lines.slice(1) : lines;
    return { name: String(explicitName).trim(), feature: String(explicitFeature || rest.join('\n')).trim() };
  }
  const [name, ...rest] = String(combined || '').split(/\r?\n/);
  return { name: String(name || '').trim(), feature: String(explicitFeature || rest.join('\n')).trim() };
}

/** 从 file 解析为行数据 */
export const SOURCE_LOCATION = Symbol('import source location');

export async function parseExcel(file, { includeLocation = false } = {}) {
  const workbook = await parseImportFile(file);
  const region = detectImportRegions(workbook).find(item => !item.hidden && item.rows.length);
  if (region) {
    const rows = legacyRowsFromRegion(region);
    if (includeLocation) rows.forEach((record, index) => {
      const row = region.rows[index];
      record[SOURCE_LOCATION] = { sheetName: region.sheetName, regionId: region.id, sourceRowNumber: row.sourceRowNumber,
        sourceRowNumbers: [row.sourceRowNumber, ...(row.continuationRows || [])] };
    });
    return rows;
  }
  throw new Error('未能识别清单表头，请确认文件包含项目名称、单位、工程量等字段。');
}

/**
 * 读取完整导入工作簿，保留合并区域、可见性、原始矩阵和公式警告。
 */
export async function parseImportFile(file, options = {}) {
  if (!file?.arrayBuffer) throw new Error('请选择可读取的表格文件');
  const fileName = String(file.name || '未命名表格');
  const extension = (fileName.match(/\.([^.]+)$/)?.[1] || '').toLowerCase();
  if (!['xlsx', 'xls', 'csv'].includes(extension)) throw new Error('仅支持 .xlsx、.xls 和 .csv 文件');
  const maxFileSizeBytes = Number(options.maxFileSizeBytes || 200 * 1024 * 1024);
  if (Number(file.size || 0) > maxFileSizeBytes) throw new Error(`文件超过 ${Math.round(maxFileSizeBytes / 1024 / 1024)}MB 上限，请拆分后导入`);
  const XLSX = await ensureXlsx();
  const buffer = await file.arrayBuffer();
  let workbook;
  let csvMeta = null;
  const warnings = [];
  try {
    if (extension === 'csv') {
      const decoded = decodeCsvBuffer(buffer, options.csvEncoding, options.csvDelimiter);
      csvMeta = { encoding: decoded.encoding, delimiter: decoded.delimiter, delimiterConfidence: decoded.delimiterConfidence };
      warnings.push(...decoded.warnings);
      workbook = XLSX.read(decoded.text, { type: 'string', raw: true, cellText: true, cellFormula: true, nodim: true, FS: decoded.delimiter });
    } else {
      workbook = XLSX.read(buffer, { type: 'array', cellText: true, cellFormula: true, cellNF: true, nodim: true });
    }
  } catch (error) {
    throw new Error(`文件解析失败：${error.message || '文件损坏或格式不支持'}`);
  }
  const sheets = (workbook.SheetNames || []).map((name, index) => {
    const worksheet = workbook.Sheets[name];
    const ref = worksheet?.['!ref'] || '';
    const start = ref ? XLSX.utils.decode_range(ref).s : { r: 0, c: 0 };
    const matrix = XLSX.utils.sheet_to_json(worksheet, { header: 1, defval: '', raw: true, blankrows: true });
    if (ref && options.keepPercentFormat && extension !== 'csv') keepExcelPercentCells(worksheet, matrix, start);
    const formulaWarnings = findFormulaWarnings(worksheet, name);
    return {
      name,
      index,
      hidden: Number(workbook.Workbook?.Sheets?.[index]?.Hidden || 0) > 0,
      visibility: Number(workbook.Workbook?.Sheets?.[index]?.Hidden || 0),
      matrix,
      rowOffset: start.r,
      columnOffset: start.c,
      merges: (worksheet?.['!merges'] || []).map(range => ({ s: { ...range.s }, e: { ...range.e } })),
      ref,
      fullRef: worksheet?.['!fullref'] || '',
      warnings: formulaWarnings,
    };
  });
  sheets.forEach(sheet => warnings.push(...sheet.warnings));
  if (!sheets.some(sheet => sheet.matrix.some(row => row.some(cell => String(cell ?? '').trim())))) throw new Error('文件中没有可读取的数据');
  markExportedQuoteSheet(sheets);
  return {
    fileName,
    fileType: extension,
    size: Number(file.size || buffer.byteLength || 0),
    sheets: unpackBoqLibrarySnapshots(sheets),
    warnings: [...new Set(warnings)],
    csv: csvMeta,
  };
}

function markExportedQuoteSheet(sheets) {
  const details = sheets.find(sheet => sheet.name === QUOTE_DETAIL_SHEET);
  const info = sheets.find(sheet => sheet.name === QUOTE_INFO_SHEET);
  if (!details || info?.matrix[0]?.[0] !== '项目信息' || info.matrix[0][1] !== '记录值') return;
  const metadata = new Map(info.matrix.slice(1).map(row => [row[0], row[1]]));
  const currency = normalizeCurrency(metadata.get('报价币种'), '');
  if (!currency || !metadata.get('报价版本') || !metadata.has('报价合计')) return;
  const format = metadata.get('报价文件格式');
  if (format && format !== QUOTE_FORMAT) return;
  const expected = [...HEADER_BOQ, ...QUOTE_SOURCE_HEADERS, ...(format ? QUOTE_SECTION_HEADERS : [])];
  if (details.matrix.some(row => expected.every(header => row.includes(header)))) {
    details.quoteWorkbook = { currency };
  }
}

function keepExcelPercentCells(worksheet, matrix, start) {
  for (const [address, cell] of Object.entries(worksheet)) {
    if (!Number.isFinite(cell?.v) || typeof cell.z !== 'string' || !cell.w?.includes('%')) continue;
    const format = cell.z.replace(/"[^"]*"|\\./g, '');
    if (!format.includes('%')) continue;
    const { r, c } = XLSX.utils.decode_cell(address);
    const row = matrix[r - start.r];
    if (row) row[c - start.c] = `${cell.v * 100}%`;
  }
}

/**
 * 为 AI 导入向导读取整个工作簿摘要。它不要求标准清单表头，供用户先选工作表，
 * 真正的字段合法性仍由确认页控制。
 */
export async function readWorkbookSummary(file) {
  const workbook = await parseImportFile(file);
  return summarizeSheetMatrices(workbook.sheets).map(sheet => {
    const source = workbook.sheets.find(item => item.name === sheet.name);
    return {
    ...sheet,
    hidden: Boolean(source?.hidden),
    merges: source?.merges || [],
    warnings: source?.warnings || [],
    };
  });
}

function legacyRowsFromRegion(region) {
  const labels = new Map();
  const seen = new Map();
  region.columns.forEach(column => {
    const base = column.path.length === 1
      ? `${column.leaf}${column.unitHint ? ` ${column.unitHint}` : ''}`
      : `${column.path.join(' ')}${column.unitHint ? ` ${column.unitHint}` : ''}`;
    const count = (seen.get(base) || 0) + 1;
    seen.set(base, count);
    labels.set(column.id, count === 1 ? base : `${base}_${count}`);
  });
  return region.rows.map(row => Object.fromEntries(region.columns.map(column => [labels.get(column.id), row.values[column.id] ?? ''])));
}

export function decodeCsvBuffer(buffer, requestedEncoding = '', requestedDelimiter = '') {
  const bytes = new Uint8Array(buffer);
  const warnings = [];
  const normalized = String(requestedEncoding || '').toLowerCase();
  const encodings = normalized ? [normalized] : ['utf-8', 'gb18030'];
  for (const encoding of encodings) {
    try {
      const text = new TextDecoder(encoding, { fatal: encoding === 'utf-8' }).decode(bytes).replace(/^\ufeff/, '');
      if (!normalized && encoding !== 'utf-8') warnings.push(`CSV 未能按 UTF-8 解码，已改用 ${encoding.toUpperCase()}`);
      const delimiterResult = detectCsvDelimiter(text, requestedDelimiter);
      warnings.push(...delimiterResult.warnings);
      return { text, encoding, delimiter: delimiterResult.delimiter, delimiterConfidence: delimiterResult.confidence, warnings };
    } catch {
      // 继续尝试下一种常见编码。
    }
  }
  throw new Error('CSV 编码无法识别，请手动选择 UTF-8 或 GB18030');
}

function detectCsvDelimiter(text, requestedDelimiter = '') {
  const allowed = [',', '\t', ';'];
  const explicit = requestedDelimiter === 'tab' ? '\t' : requestedDelimiter;
  if (allowed.includes(explicit)) return { delimiter: explicit, confidence: 1, warnings: [] };
  const lines = String(text || '').split(/\r?\n/).filter(line => line.trim()).slice(0, 12);
  const scores = allowed.map(delimiter => {
    const counts = lines.map(line => countCsvDelimiter(line, delimiter));
    const positive = counts.filter(Boolean);
    const common = positive.length ? Math.max(...positive.map(count => positive.filter(value => value === count).length)) : 0;
    return { delimiter, score: positive.length ? (positive.length / Math.max(1, lines.length)) * 0.6 + (common / positive.length) * 0.4 : 0 };
  }).sort((a, b) => b.score - a.score);
  const best = scores[0] || { delimiter: ',', score: 0 };
  const confidence = Math.max(0, Math.min(1, best.score - (scores[1]?.score || 0) * 0.35));
  return {
    delimiter: best.score ? best.delimiter : ',',
    confidence,
    warnings: confidence < 0.6 ? ['CSV 分隔符识别置信度较低，可在上传页手动选择'] : [],
  };
}

function countCsvDelimiter(line, delimiter) {
  let quoted = false;
  let count = 0;
  for (let index = 0; index < line.length; index += 1) {
    if (line[index] === '"') quoted = !quoted;
    else if (!quoted && line[index] === delimiter) count += 1;
  }
  return count;
}

function findFormulaWarnings(worksheet, sheetName) {
  const warnings = [];
  if (!worksheet || Array.isArray(worksheet)) return warnings;
  Object.entries(worksheet).forEach(([address, cell]) => {
    if (address.startsWith('!') || !cell?.f) return;
    if (cell.v === undefined || cell.v === null || cell.v === '') warnings.push(`工作表「${sheetName}」${address} 的公式没有可用缓存结果`);
  });
  return warnings.slice(0, 50);
}

export function summarizeSheetMatrices(sheets = []) {
  return sheets.map(sheet => summarizeSheetMatrix(sheet.name, sheet.matrix)).filter(sheet => sheet.rowCount > 0);
}

function summarizeSheetMatrix(name, matrix = []) {
  const rows = matrix.map(row => Array.isArray(row) ? row : []);
  const nonEmpty = rows.filter(row => row.some(cell => String(cell ?? '').trim() !== ''));
  const detectedHeader = findHeaderRow(rows);
  const fallbackHeader = detectedHeader < 0 ? findFallbackHeaderRow(rows) : -1;
  const headerIndex = detectedHeader >= 0 ? detectedHeader : fallbackHeader;
  if (headerIndex < 0) {
    return { name, rowCount: nonEmpty.length, headerIndex: -1, headers: [], rows: [], previewRows: [] };
  }
  const firstHeader = rows[headerIndex];
  const secondHeader = rows[headerIndex + 1] || [];
  const hasSecondHeader = detectedHeader >= 0 && headerSignalCount(secondHeader) > 0 && secondHeader.some(isHeaderContinuation);
  const headers = dedupeHeaders(firstHeader.map((cell, index) => mergeHeaderCell(cell, hasSecondHeader ? secondHeader[index] : '')));
  const dataStart = headerIndex + (hasSecondHeader ? 2 : 1);
  const records = rows.slice(dataStart)
    .filter(row => row.some(cell => String(cell ?? '').trim() !== ''))
    .map(row => headers.reduce((record, header, index) => {
      if (header) record[header] = row[index] ?? '';
      return record;
    }, {}));
  return {
    name,
    rowCount: nonEmpty.length,
    headerIndex,
    headers,
    rows: records,
    previewRows: records.slice(0, 5),
    combinedNameFeature: detectCombinedNameFeatureMeta(headers, records),
  };
}

export function detectCombinedNameFeatureMeta(headers = [], rows = []) {
  const source = headers.find(header => normalizeImportHeader(header) === '项目名称项目特征');
  if (!source) return null;
  const samples = rows
    .map(row => splitCombinedNameFeature(row?.[source]))
    .filter(item => item.raw)
    .slice(0, 50);
  const validSampleCount = samples.filter(item => item.name && item.feature).length;
  return {
    source,
    strategy: 'first_line_name_rest_feature',
    status: samples.length && validSampleCount === samples.length ? 'ready' : 'invalid',
    sampleCount: samples.length,
    validSampleCount,
    preview: samples.slice(0, 3).map(({ name, feature }) => ({ name, feature })),
  };
}

function splitCombinedNameFeature(value) {
  const lines = String(value ?? '').replace(/\r\n?/g, '\n').split('\n').map(line => line.trim()).filter(Boolean);
  return { raw: String(value ?? '').trim(), name: lines[0] || '', feature: lines.slice(1).join('\n') };
}

export function rowsFromSheetMatrix(matrix = []) {
  const rows = matrix.map(row => Array.isArray(row) ? row : []);
  const headerIndex = findHeaderRow(rows);
  if (headerIndex < 0) throw new Error('未能识别清单表头');
  const firstHeader = rows[headerIndex];
  const secondHeader = rows[headerIndex + 1] || [];
  const hasSecondHeader = headerSignalCount(secondHeader) > 0 && secondHeader.some(isHeaderContinuation);
  const headers = firstHeader.map((cell, index) => mergeHeaderCell(cell, hasSecondHeader ? secondHeader[index] : ''));
  const uniqueHeaders = dedupeHeaders(headers);
  const dataStart = headerIndex + (hasSecondHeader ? 2 : 1);

  return rows.slice(dataStart)
    .filter(row => row.some(cell => String(cell ?? '').trim() !== ''))
    .map(row => uniqueHeaders.reduce((record, header, index) => {
      if (header) record[header] = row[index] ?? '';
      return record;
    }, {}));
}

function findHeaderRow(rows) {
  const candidateRows = rows.slice(0, 8);
  let bestIndex = -1;
  let bestScore = 0;
  candidateRows.forEach((row, index) => {
    const score = headerSignalCount(row) * 100 + row.filter(cell => String(cell ?? '').trim() !== '').length;
    if (score > bestScore) {
      bestScore = score;
      bestIndex = index;
    }
  });
  return bestScore >= 200 ? bestIndex : -1;
}

function findFallbackHeaderRow(rows) {
  const max = Math.min(rows.length, 12);
  for (let index = 0; index < max; index += 1) {
    const filled = rows[index].filter(cell => String(cell ?? '').trim() !== '');
    if (filled.length >= 2 && filled.some(cell => /名称|内容|单位|数量|工程|编码|编号|描述|项目/i.test(String(cell)))) return index;
  }
  return -1;
}

function headerSignalCount(row) {
  return row.filter(cell => isHeaderLike(cell)).length;
}

function isHeaderLike(value) {
  const header = normalizeImportHeader(value);
  return ['项目名称', '清单名称', '项目特征', '计量单位', '单位', '工程量', '工程数量', '综合单价', '合价', '金额', '项目编码', '序号']
    .some(signal => header === normalizeImportHeader(signal) || header.includes(normalizeImportHeader(signal)));
}

function isHeaderContinuation(value) {
  const raw = String(value ?? '').trim();
  const normalized = normalizeImportHeader(value);
  return isHeaderLike(value) || /^(m2|m3|m²|m³|元|含税|不含税|数量|单价|合价)$/i.test(raw) || /^(m2|m3|m²|m³|数量|单价|合价)$/.test(normalized);
}

function mergeHeaderCell(first, second) {
  const left = String(first ?? '').trim();
  const right = String(second ?? '').trim();
  if (!right || !isHeaderContinuation(right)) return left;
  if (!left) return right;
  return normalizeImportHeader(left) === normalizeImportHeader(right) ? left : `${left} ${right}`;
}

function dedupeHeaders(headers) {
  const seen = new Map();
  return headers.map((header, index) => {
    const value = String(header || '').trim() || `未命名列${index + 1}`;
    const count = (seen.get(value) || 0) + 1;
    seen.set(value, count);
    return count === 1 ? value : `${value}_${count}`;
  });
}

/** 判断一行属于哪种格式 */
export function detectRowKind(row) {
  if (row['清单名称'] || row['综合单价组成']) return 'quota';
  if (row['项目名称'] || row['项目编码'] || row['名称'] || row['项目名称\n项目特征']) return 'boq';
  return 'unknown';
}

/** 把 Excel 行转成 quota_item */
export function rowToQuotaItem(row) {
  const priceColumn = Object.keys(row).find(key => ['综合单价', '清单单价', '单价'].includes(stripImportCurrency(key).replace(/[()（）\[\]\s]/g, '')));
  const rawPrice = row[priceColumn];
  const amount = normalizeImportNumber(rawPrice, { fallback: null, allowPercent: false });
  const currencyCell = firstValue(row, ['币种','货币','货币代码']);
  const currencies = new Set([...importCurrencyMarkers(priceColumn), ...importCurrencyMarkers(rawPrice)]);
  if (currencyCell !== '') currencies.add(quotaImportCurrency(currencyCell));
  const [currency = 'CNY'] = currencies;
  const { name, feature } = splitNameFeature(row);
  const breakdown = {};
  for (const key of QUOTA_BREAKDOWN_HEADERS) {
    const value = normalizeImportNumber(row[key], { fallback: null });
    if (value !== null) breakdown[key] = value;
  }
  return {
    code: firstValue(row, ['定额编码', '编码', '项目编码']) || '',
    specialty: firstValue(row, ['专业', '适用专业']),
    category: firstValue(row, ['分类']) || categoryGuess(name),
    name,
    feature,
    work:     row['工作内容'] || '',
    rule:     row['工程量计算规则'] || '',
    unit:     firstValue(row, ['单位', '计量单位']),
    priceTotal: amount ?? 0, priceProvided: amount !== null, priceMissing: amount === null,
    invalidPrice: hasImportNumber(rawPrice) && amount === null, invalidCurrency: currencies.size > 1 || !currency || !quotaImportCurrency(currency),
    useBreakdown: row['启用人材机拆分'] == null || row['启用人材机拆分'] === '' ? undefined : ['是', 'true', '1', '启用'].includes(String(row['启用人材机拆分']).trim().toLowerCase()),
    breakdown,
    tags: row['关键词标签'] ? String(row['关键词标签']).split(/[,，]/).map(item => item.trim()).filter(Boolean) : undefined,
    source: row['定额来源'], applicableRegion: firstValue(row, ['适用地区','地区']), edition: firstValue(row, ['定额版本','定额版次','版次','版本']), currency,
    priceNote: row['调价依据'], breakdownOrigin: row['分项依据'],
  };
}

/** 把 Excel 行转成 boq 行（不依赖项目 id，由调用方注入） */
export function rowToBOQ(row, projectId) {
  const { name, feature } = splitNameFeature(row);
  const qty = parseFloat(firstValue(row, ['工程数量', '工程量', '数量'])) || 0;
  const price = parseFloat(firstValue(row, ['综合单价', '单价'])) || 0;
  return {
    projectId,
    code: firstValue(row, ['项目编码', '编码']) || '',
    name,
    feature,
    unit: firstValue(row, ['计量单位', '单位']) || '',
    qty,
    factor: 1,
    unitPrice: price,
    amount: calculateAmount(qty, price, 1),
    priceMissing: !(price > 0),
  };
}

/** 把 Excel 行转为独立清单库条目（不写入存储） */
export function rowToBoqLibraryItem(row) {
  const { name, feature } = splitNameFeature(row);
  return {
    major: firstValue(row, ['专业', '适用专业']),
    code: firstValue(row, ['清单编码', '项目编码', '编码']),
    name,
    feature,
    unit: firstValue(row, ['单位', '计量单位']),
    defaultQty: parseFloat(firstValue(row, ['默认工程量', '工程数量', '工程量', '数量'])) || 0,
    scope: firstValue(row, ['适用范围']),
    structureGroup: firstValue(row, ['结构分组', '费用分类']),
    quotaRefs: firstValue(row, ['关联定额编码', '关联定额', '定额编码']),
    quotaRelationData: row[BOQ_SNAPSHOT_COLUMN],
    source: firstValue(row, ['来源']),
    version: firstValue(row, ['版本']),
    note: firstValue(row, ['备注']),
  };
}

/** 导出当前工作稿或指定版本。已保存的报价使用该版本的清单和计价资料。 */
export async function exportBOQExcel(project, boq = [], { version = null, quotaRelations = [] } = {}) {
  const XLSX = await ensureXlsx();
  const context = version?.projectSnapshot || project;
  const currency = normalizeCurrency(version?.currency || project.currency);
  const lines = version ? version.lines || [] : boq;
  const versionLabel = version ? version.name || '未命名版本' : '当前工作稿';
  const exportedAt = new Date();
  const linksByLine = new Map();
  quotaRelations.forEach(link => {
    const links = linksByLine.get(link.projectBoqLineId) || [];
    links.push(link);
    linksByLine.set(link.projectBoqLineId, links);
  });
  const groups = new Map();
  lines.forEach(line => {
    const section = [line.sourceUnitName || '', line.sourceSectionCode || '', line.sourceSectionName || ''];
    const key = JSON.stringify(section);
    const group = groups.get(key) || { section, lines: [], total: 0 };
    group.lines.push(line);
    group.total += storedLineAmount(line);
    groups.set(key, group);
  });
  const total = lines.reduce((sum, line) => sum + storedLineAmount(line), 0);
  const aoa = [
    [`项目名称：${context.name || '未填写'}`],
    [`报价版本：${versionLabel}    币种：${currency}`],
    [],
    [...HEADER_BOQ, ...QUOTE_SOURCE_HEADERS, ...QUOTE_SECTION_HEADERS],
  ];
  let sequence = 0;
  groups.forEach(({ section: [unit, code, section], lines, total }) => {
    const label = [unit, section].filter(Boolean).join(' / ');
    if (label || code) aoa.push(['', code, label || '分部', '', '', '', '', '']);
    lines.forEach(line => {
      const lineNumber = line.sourceRowNumbers?.length
        ? line.sourceRowNumbers.join('、') : line.sourceRowNumber || '未记录';
      const links = version ? line.quotaRelations || [] : linksByLine.get(line.id) || [];
      aoa.push([
        ++sequence, line.code || '', line.name, line.feature || '', line.unit || '',
        Number(line.qty || 0), Number(line.unitPrice || 0), storedLineAmount(line),
        currency, unit, line.sourceName || line.sourceDocumentTitle || '未记录', line.sourceSheetName || '未记录',
        String(lineNumber), line.batchId || '', quoteLineBasis(line, links), code, section,
      ]);
    });
    if (label || code) aoa.push(['', '', '分部小计', '', '', '', '', total]);
  });
  aoa.push([], ['', '', '', '', '', '合计', '', total]);

  const metadata = [
    ['项目信息', '记录值'],
    ['项目名称', context.name || ''], ['项目编号', context.code || ''], ['项目类型', context.type || ''],
    ['规模', context.scale || ''], ['建筑面积（㎡）', context.area || ''], ['设计日处理量（万m³/d）', context.dailyCapacity || ''],
    ['计价地区', [context.pricingRegion?.province, context.pricingRegion?.city, context.pricingRegion?.district].filter(Boolean).join(' / ') || context.region || ''],
    ['计价日期', context.pricingDate || ''], ['价格年份', context.priceYear || ''], ['计价阶段', context.stage || ''],
    ['报价版本', versionLabel], ['版本编号', version?.id || ''], ['版本保存时间', version?.createdAt || ''],
    ['报价币种', currency], ['报价合计', total], ['导出时间', exportedAt.toISOString()],
    ['报价文件格式', QUOTE_FORMAT],
  ];
  if (version && !version.projectSnapshot) metadata.push(['项目资料', '旧版本使用当前项目资料']);
  if (version && !version.currency) metadata.push(['币种依据', '旧版本使用当前项目本位币']);

  const ws = XLSX.utils.aoa_to_sheet(aoa);
  ws['!cols'] = [6, 14, 36, 50, 10, 12, 12, 14, 10, 24, 30, 22, 12, 24, 56, 14, 24].map(wch => ({ wch }));
  const info = XLSX.utils.aoa_to_sheet(metadata);
  info['!cols'] = [{ wch: 26 }, { wch: 46 }];
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, QUOTE_DETAIL_SHEET);
  XLSX.utils.book_append_sheet(wb, info, QUOTE_INFO_SHEET);
  XLSX.writeFile(wb, `${context.name || '项目'}-${versionLabel}-报价单-${exportedAt.getTime()}.xlsx`);
}

function quoteLineBasis(line, links) {
  const basis = [];
  if (line.amountRule === 'sourceAmount' && line.sourceAmount !== null && line.sourceAmount !== undefined && line.sourceAmount !== '') {
    basis.push('采用原表合价');
  }
  links.forEach(link => {
    const quota = link.quotaSnapshot;
    const label = [quota?.code, quota?.name, quota?.edition || quota?.priceVersion, link.quotaItemId].filter(Boolean).join(' · ');
    if (label) basis.push(`关联定额 ${label}`);
  });
  if (line.resourcePriceId) {
    const resource = [line.resourceSnapshot?.name, line.resourcePriceSnapshot?.priceDate, line.resourcePriceId].filter(Boolean).join(' · ');
    basis.push(`材料设备价格 ${resource}`);
  }
  return basis.join(' / ') || '未记录';
}

export async function exportCostEstimateExcel(project, lines, summary) {
  const XLSX = await ensureXlsx();
  const sourceLabels = new Map(COST_SOURCE_OPTIONS.map(({ value, label }) => [value, label]));
  const detail = [[
    '序号', '项目编码', '项目名称', '项目特征', '单位', '工程量', '投标综合单价', '投标合价',
    '内部成本单价', '内部成本合价', '成本/投标比例', '成本来源', '计入测算', '复核状态', '成本依据与风险备注',
  ]];
  lines.forEach((line, index) => {
    const priced = hasCostPrice(line);
    const bidAmount = storedLineAmount(line);
    const costAmount = calculateCostAmount(line);
    detail.push([
      index + 1, line.code || '', line.name || '', line.feature || '', line.unit || '', Number(line.qty || 0),
      Number(line.unitPrice || 0), bidAmount, priced ? Number(line.costUnitPrice) : '', priced ? costAmount : '',
      priced && bidAmount > 0 ? costAmount / bidAmount : '',
      sourceLabels.get(line.costSource) || '', line.costIncluded === false ? '否' : '是',
      line.costReviewStatus === 'pending' ? '待复核' : priced ? '已覆价' : '未覆价',
      line.costNote || '',
    ]);
  });

  const settings = summary.settings || {};
  const overview = [
    ['项目成本测算', project.name || ''],
    ['项目类型', project.type || ''],
    ['计价地区', [project.pricingRegion?.province, project.pricingRegion?.city, project.pricingRegion?.district].filter(Boolean).join(' / ') || project.region || ''],
    ['计价日期', project.pricingDate || ''],
    [],
    ['指标', '金额/比例'],
    ['纳入测算投标价', Number(summary.bidTotal || 0)],
    ['目标利润率', Number(settings.targetProfitRate || 0) / 100],
    ['目标成本上限', Number(summary.targetCost || 0)],
    ['直接成本', Number(summary.directCost || 0)],
    [`措施及临设费（${Number(settings.measureRate || 0)}%）`, Number(summary.measureCost || 0)],
    ['暂列及专业分包', Number(settings.provisionalAmount || 0)],
    ['其他成本', Number(settings.otherAmount || 0)],
    ['回收残值（扣减）', Number(settings.recoveryAmount || 0)],
    [`税金（${Number(settings.taxRate || 0)}%）`, Number(summary.taxAmount || 0)],
    ['预测总成本', Number(summary.totalCost || 0)],
    ['预计利润', Number(summary.expectedProfit || 0)],
    ['利润率', Number(summary.profitMargin || 0)],
    ['目标成本余量', Number(summary.costHeadroom || 0)],
    ['覆价条目完成率', Number(summary.coverage || 0)],
    ['覆价金额覆盖率', Number(summary.valueCoverage || 0)],
    ['未覆价条目', Number(summary.missingCount || 0)],
    ['未覆价对应投标金额', Number(summary.missingBidAmount || 0)],
    ['待复核条目', Number(summary.pendingCount || 0)],
    ['待复核对应投标金额', Number(summary.pendingBidAmount || 0)],
  ];

  const detailSheet = XLSX.utils.aoa_to_sheet(detail);
  for (let row = 2; row <= detail.length; row += 1) {
    if (detailSheet[`K${row}`]) detailSheet[`K${row}`].z = '0.00%';
  }
  detailSheet['!cols'] = [
    { wch: 6 }, { wch: 16 }, { wch: 30 }, { wch: 44 }, { wch: 9 }, { wch: 12 }, { wch: 14 },
    { wch: 16 }, { wch: 14 }, { wch: 16 }, { wch: 14 }, { wch: 14 }, { wch: 10 }, { wch: 10 }, { wch: 42 },
  ];
  const overviewSheet = XLSX.utils.aoa_to_sheet(overview);
  overviewSheet['!cols'] = [{ wch: 28 }, { wch: 22 }];
  ['B7', 'B9', 'B10', 'B11', 'B12', 'B13', 'B14', 'B15', 'B16', 'B17', 'B19', 'B23', 'B25'].forEach(address => {
    if (overviewSheet[address]) overviewSheet[address].z = '#,##0.00';
  });
  ['B8', 'B18', 'B20', 'B21'].forEach(address => {
    if (overviewSheet[address]) overviewSheet[address].z = '0.00%';
  });
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, overviewSheet, '测算汇总');
  XLSX.utils.book_append_sheet(wb, detailSheet, '清单覆价明细');
  XLSX.writeFile(wb, `${project.name || '项目'}-成本测算-${Date.now()}.xlsx`);
}

/** 导出定额库模板 */
export async function exportQuotaTemplate() {
  const XLSX = await ensureXlsx();
  const data = [QUOTA_EXPORT_HEADERS, ...quotaExportRows([{
    specialty: '土建建筑', category: '土石方与支护', code: '示例-01', name: '机械挖一般土方',
    feature: '综合土壤，按实际开挖深度', work: '挖土、弃土、清理机下余土', rule: '按开挖前天然密实体积计算',
    unit: 'm³', priceTotal: 5, useBreakdown: true, breakdown: { 人工: 1, 机械: 4 }, source: '模板示例',
  }])];
  const ws = XLSX.utils.aoa_to_sheet(data);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, '定额库模板');
  XLSX.writeFile(wb, '定额库模板.xlsx');
}

/** 导出完整定额库，字段可直接再次导入，保留专业与人材机拆分。 */
export function quotaExportRows(items = []) {
  return items.map(item => {
    const breakdown = item.breakdown || {};
    return [
      item.specialty || '', item.category || '', item.code || '', item.name || '', item.feature || '', item.work || '', item.rule || '', item.unit || '', quotaStatus(item) === 'missing' ? '' : quotaPrice(item),
      item.useBreakdown ? '是' : '否',
      ...QUOTA_BREAKDOWN_HEADERS.map(key => Number(breakdown[key] || 0)),
      (item.tags || []).join('，'), item.source || '', item.applicableRegion || '', item.edition || '', item.priceNote || '', item.breakdownOrigin || '', item.currency || 'CNY',
    ];
  });
}

export async function exportQuotaLibraryExcel(items = [], { fileName } = {}) {
  const XLSX = await ensureXlsx();
  const rows = quotaExportRows(items);
  if (!rows.length) throw new Error('当前定额库没有可导出的条目');
  const ws = XLSX.utils.aoa_to_sheet([QUOTA_EXPORT_HEADERS, ...rows]);
  ws['!cols'] = [14, 16, 16, 28, 48, 36, 36, 10, 14, 14, ...QUOTA_BREAKDOWN_HEADERS.map(() => 12), 24, 24, 16, 16, 36, 20].map(wch => ({ wch }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, '定额库');
  const stamp = new Date().toISOString().slice(0, 10);
  XLSX.writeFile(wb, fileName || `定额库-${stamp}.xlsx`);
}

/** 兼容旧版导出格式：保留价格状态与可读的人材机组成。 */
export function buildQuotaExportRows(items = []) {
  const header = ['分类', '定额编码', '清单名称', '项目特征', '工作内容', '工程量计算规则', '单位', '综合单价', '价格状态', '关键词', '综合单价组成'];
  return [header, ...items.map(item => {
    const breakdown = Object.entries(item.breakdown || {})
      .map(([key, value]) => `${key}：${Number(value || 0)}`)
      .join('；');
    const priceMissing = item.priceMissing === true || !(Number(item.priceTotal) > 0);
    return [
      item.category || '', item.code || '', item.name || '', item.feature || '', item.work || '', item.rule || '', item.unit || '',
      priceMissing ? '' : Number(item.priceTotal || 0), priceMissing ? '缺单价' : '已有单价',
      Array.isArray(item.tags) ? item.tags.filter(Boolean).join('、') : String(item.tags || ''), breakdown,
    ];
  })];
}

export async function exportQuotaExcel(items = []) {
  const XLSX = await ensureXlsx();
  const ws = XLSX.utils.aoa_to_sheet(buildQuotaExportRows(items));
  ws['!cols'] = [16, 16, 30, 50, 30, 30, 10, 14, 12, 24, 36].map(wch => ({ wch }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, '定额库');
  XLSX.writeFile(wb, `定额库导出-${new Date().toISOString().slice(0, 10)}.xlsx`);
}

/** 导出独立清单库 Excel 模板 */
export async function exportBoqLibraryTemplate() {
  const XLSX = await ensureXlsx();
  const data = [
    ['专业', '清单编码', '清单名称', '项目特征', '单位', '默认工程量', '适用范围', '结构分组', '关联定额编码', '来源', '版本', '备注'],
    ['水处理工程', '030101001001', '土方开挖', '土壤类别：三类土；挖土深度：≤3m', 'm³', 100, '市政污水处理工程', 'civil', '机械挖一般土方', '企业自建', 'v1.0', '适用于一般场地开挖'],
  ];
  const ws = XLSX.utils.aoa_to_sheet(data);
  ws['!cols'] = [14, 18, 24, 50, 10, 14, 26, 14, 24, 16, 10, 30].map(wch => ({ wch }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, '清单库模板');
  XLSX.writeFile(wb, '清单库模板.xlsx');
}

export const BOQ_LIBRARY_EXPORT_HEADERS = ['专业', '清单编码', '清单名称', '项目特征', '单位', '默认工程量', '适用范围', '结构分组', '关联定额编码', '参考组成价', ...QUOTA_BREAKDOWN_HEADERS, '来源', '版本', '备注'];

export function boqLibraryExportRows(items = []) {
  return items.map(item => [
    item.major || '', item.code || '', item.name || '', item.feature || '', item.unit || '', Number(item.defaultQty || 0), item.scope || '', item.structureGroup || '',
    (item.quotaRelations || []).map(relation => relation.quotaSnapshot?.code || relation.quotaItemId || '').filter(Boolean).join('，'),
    Number(item.referenceUnitPrice || 0), ...QUOTA_BREAKDOWN_HEADERS.map(key => Number(item.referenceBreakdown?.[key] || 0)),
    item.source || '', item.version || '', item.note || '',
  ]);
}

export async function exportBoqLibraryExcel(items = [], { fileName } = {}) {
  const XLSX = await ensureXlsx();
  const rows = boqLibraryExportRows(items);
  if (!rows.length) throw new Error('当前清单库没有可导出的条目');
  const { summary, detail } = packBoqLibrarySnapshots(BOQ_LIBRARY_EXPORT_HEADERS, rows, items);
  const ws = XLSX.utils.aoa_to_sheet(summary);
  ws['!cols'] = [...[14, 18, 26, 48, 10, 14, 24, 16, 26, 14, ...QUOTA_BREAKDOWN_HEADERS.map(() => 12), 16, 10, 30].map(wch => ({ wch })), { hidden: true }];
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, '清单库');
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(detail), BOQ_SNAPSHOT_SHEET);
  wb.Workbook = { Sheets: [{ Hidden: 0 }, { Hidden: 1 }] };
  XLSX.writeFile(wb, fileName || `清单库-${new Date().toISOString().slice(0, 10)}.xlsx`);
}

export function getResourceTemplateData(resourceType) {
  const equipment = resourceType === 'equipment';
  const fields = getImportSchema(equipment ? 'equipment' : 'material').fields;
  const templateLabels = { code: '编码', province: '省', city: '市' };
  const common = { brand: '示例品牌', manufacturer: '示例厂家', status: 'active', priceDate: '2026-07-01', province: '四川', city: '成都', priceBasis: '到场价', taxRate: 13 };
  const sample = equipment ? {
    ...common, code: 'E-001', category: '泵类', name: '潜水排污泵', specModel: 'Q=25m³/h H=15m', unit: '台',
    standard: 'GB/T 24674', processStage: '污泥泵房', tags: '泵,污泥', unitPrice: 12800, sourceType: '供应商报价',
    taxIncluded: '是', supplier: '示例供应商', base: 11000, freight: 800, installation: 800, commissioning: 200,
  } : {
    ...common, code: 'M-001', category: '管材', name: 'UPVC 管', specModel: 'DN200 PN1.0', unit: 'm',
    standard: 'GB/T 10002.1', processStage: '生化池', tags: '管材,UPVC', unitPrice: 126, sourceType: '官方信息价',
    taxIncluded: '否', base: 110, freight: 16, installation: 0, commissioning: 0,
  };
  return {
    rows: [fields.map(field => templateLabels[field.key] || field.label), fields.map(field => sample[field.key] ?? '')],
    sheetName: equipment ? '设备库模板' : '材料库模板',
    fileName: equipment ? '设备库导入模板.xlsx' : '材料库导入模板.xlsx',
  };
}

export async function exportResourceTemplate(resourceType) {
  const XLSX = await ensureXlsx();
  const template = getResourceTemplateData(resourceType);
  const ws = XLSX.utils.aoa_to_sheet(template.rows);
  ws['!cols'] = template.rows[0].map((header, index) => ({ wch: index === 2 ? 24 : Math.max(10, String(header).length * 2 + 2) }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, template.sheetName);
  XLSX.writeFile(wb, template.fileName);
}

export function resourceExportRows(resourceType, resources = [], prices = new Map()) {
  const equipment = resourceType === 'equipment';
  return resources.map(item => {
    const price = prices.get(item.id) || {};
    const components = price.components || {};
    return [
      item.code || '', item.category || '', item.name || '', item.specModel || '', item.unit || '', item.brand || '', item.manufacturer || '', item.standard || '', item.processStage || '', (item.tags || []).join('，'), item.status || 'active', item.note || '',
      Number(price.unitPrice || 0), price.priceDate || '', price.validFrom || '', price.validTo || '', price.region?.province || '', price.region?.city || '', price.region?.district || '', price.sourceType || '', price.priceBasis || '', price.taxIncluded ? '是' : '否', Number(price.taxRate || 0) * 100, price.supplier || '', price.installationScope || '', Number(components.base || 0), Number(components.freight || 0), Number(components.installation || 0), Number(components.commissioning || 0), price.note || '',
    ];
  });
}

export async function exportResourceLibraryExcel(resourceType, resources = [], prices = new Map(), { fileName } = {}) {
  const XLSX = await ensureXlsx();
  const template = getResourceTemplateData(resourceType);
  const rows = resourceExportRows(resourceType, resources, prices);
  if (!rows.length) throw new Error(`当前${resourceType === 'equipment' ? '设备' : '材料'}库没有可导出的条目`);
  const ws = XLSX.utils.aoa_to_sheet([template.rows[0], ...rows]);
  ws['!cols'] = template.rows[0].map((header, index) => ({ wch: index === 2 ? 24 : Math.max(10, String(header).length * 2 + 2) }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, resourceType === 'equipment' ? '设备库' : '材料库');
  const label = resourceType === 'equipment' ? '设备库' : '材料库';
  XLSX.writeFile(wb, fileName || `${label}-${new Date().toISOString().slice(0, 10)}.xlsx`);
}

export const exportMaterialTemplate = () => exportResourceTemplate('material');
export const exportEquipmentTemplate = () => exportResourceTemplate('equipment');

export function exportImportTemplate(targetType) {
  const exporters = {
    project_boq: exportProjectBoqTemplate,
    boq_library: exportBoqLibraryTemplate,
    boq_quota_bundle: exportBoqQuotaBundleTemplate,
    quota: exportQuotaTemplate,
    material: exportMaterialTemplate,
    equipment: exportEquipmentTemplate,
  };
  if (!Object.hasOwn(exporters, targetType)) throw new Error('不支持的导入模板');
  return exporters[targetType]();
}

function exportProjectBoqTemplate() {
  return writeImportTemplate('工程量清单导入模板', [
    HEADER_BOQ,
    [1, '示例-001', '示例混凝土垫层', 'C15，厚100mm', 'm³', 10, 320, 3200],
  ], [6, 18, 28, 34, 10, 12, 12, 12]);
}

function exportBoqQuotaBundleTemplate() {
  return writeImportTemplate('清单及定额组合导入模板', [
    ['层级', '编码', '名称', '项目特征', '单位', '工程量', '综合单价', '合价', '人工费', '材料费', '机械费', '管理费', '利润'],
    ['清单', '示例-001', '示例混凝土垫层', 'C15，厚100mm', 'm³', 10, 320, 3200],
    ['定额', '示例-A01', '示例现浇混凝土垫层', '同上清单的定额子目', 'm³', 10, 320, 3200, 58, 210, 20, 18, 14],
  ], [10, 18, 30, 34, 10, 12, 12, 12, 10, 10, 10, 10, 10]);
}

async function writeImportTemplate(name, rows, widths) {
  const XLSX = await ensureXlsx();
  const sheet = XLSX.utils.aoa_to_sheet(rows);
  sheet['!cols'] = widths.map(wch => ({ wch }));
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, sheet, name);
  XLSX.writeFile(workbook, `${name}.xlsx`);
}
