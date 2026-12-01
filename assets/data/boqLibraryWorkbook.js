import { finiteAmount } from '../utils/costing.js?v=6.15';
import { normalizeCurrency } from '../utils/currency.js?v=6.15';

export const BOQ_SNAPSHOT_SHEET = '清单计价快照';
export const BOQ_SNAPSHOT_COLUMN = '定额套用快照';
const keyHeader = '计价快照编号';
const snapshotHeader = ['计价快照编号', '分段序号', '分段总数', '套用快照数据 v1'];
const cellLength = 28000;

// Keep the summary readable. Each snapshot uses as many cells as needed to fit Excel's text limit.
export function packBoqLibrarySnapshots(headers, rows, items) {
  const detail = [snapshotHeader];
  const summary = [[...headers, keyHeader], ...rows.map((row, index) => {
    const key = `L${index + 1}`;
    const json = JSON.stringify(items[index].quotaRelations || []);
    const chunks = [];
    for (let start = 0; start < json.length;) {
      let end = Math.min(start + cellLength, json.length);
      if (/[\uD800-\uDBFF]/.test(json.charAt(end - 1))) end--;
      chunks.push(json.slice(start, end));
      start = end;
    }
    chunks.forEach((chunk, part) => detail.push([key, part + 1, chunks.length, chunk]));
    return [...row, key];
  })];
  return { summary, detail };
}

export function unpackBoqLibrarySnapshots(sheets) {
  const detail = sheets.find(sheet => sheet.name === BOQ_SNAPSHOT_SHEET);
  const validDetail = detail && snapshotHeader.every((label, index) => detail.matrix[0]?.[index] === label);
  const groups = new Map();
  if (validDetail) {
    for (const [key, part, count, chunk] of detail.matrix.slice(1)) {
      if (!key) continue;
      if (!groups.has(key)) groups.set(key, { count, parts: new Map(), invalid: false });
      const entry = groups.get(key);
      if (!Number.isInteger(part) || part < 1 || part > count || count !== entry.count || entry.parts.has(part) || typeof chunk !== 'string') {
        entry.invalid = true;
      } else entry.parts.set(part, chunk);
    }
  }
  return sheets.filter(sheet => !validDetail || sheet !== detail).map(sheet => {
    const headerIndex = sheet.matrix.findIndex(row => row.includes(keyHeader) && row.includes('清单名称'));
    if (headerIndex < 0) return sheet;
    const column = sheet.matrix[headerIndex].indexOf(keyHeader);
    const matrix = sheet.matrix.map((row, index) => {
      if (index < headerIndex || !row.some(cell => cell !== '')) return row;
      const entry = groups.get(row[column]);
      const copy = [...row];
      copy[column] = index === headerIndex ? BOQ_SNAPSHOT_COLUMN : !entry || entry.invalid || entry.parts.size !== entry.count
        ? '快照缺失或不完整' : [...entry.parts].sort(([a], [b]) => a - b).map(([, chunk]) => chunk).join('');
      return copy;
    });
    return { ...sheet, matrix };
  });
}

export function readBoqLibrarySnapshot(payload) {
  if (payload == null || payload === '') return undefined;
  try {
    const links = typeof payload === 'string' ? JSON.parse(payload) : payload;
    return Array.isArray(links) && links.every(link =>
      link && ['per_unit', 'total'].includes(link.quantityBasis) && finiteAmount(link.quantityValue) !== null
      && finiteAmount(link.adjustmentFactor ?? 1) !== null
      && link.quotaSnapshot && finiteAmount(link.quotaSnapshot.priceTotal) !== null
      && (!link.quotaSnapshot.currency || normalizeCurrency(link.quotaSnapshot.currency, ''))
    ) ? links : null;
  } catch { return null; }
}
