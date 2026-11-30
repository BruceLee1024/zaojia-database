import { esc, fmtMoney } from '../utils/dom.js?v=6.15';

const eventNames = { manual: '手工录入', import: '表格导入', composition: '资源组成', copy: '复制定额' };

function sourceLabel({ name, sheet, row }) {
  return [name, sheet, row ? `第 ${row} 行` : ''].filter(Boolean).join(' · ');
}

function routeButton(view, params, label) {
  return `<button type="button" class="text-left text-teal-700 underline" onclick="window.__quota.openTrace('${view}',${esc(JSON.stringify(params))})">${esc(label)}</button>`;
}

function moneyPerUnit(value, unit, status, currency) {
  if (status === 'missing') return '待补价';
  return value == null ? '未记录' : fmtMoney(value, currency) + (unit ? '/' + esc(unit) : '');
}

function details(title, entries) {
  return entries.length ? `<details class="mt-2"><summary class="cursor-pointer text-slate-700">${title}（${entries.length}）</summary>
    <ul class="mt-1 space-y-1 pl-3">${entries.map(entry => `<li>${entry}</li>`).join('')}</ul></details>` : '';
}

export function quotaTracePanel(item) {
  const { imports = [], projects = [], versions = [] } = item.trace || {};
  const metadata = [item.source, item.applicableRegion, item.edition].filter(Boolean);
  const sources = imports.map(entry => routeButton('ai-import', { batchId: entry.batchId }, sourceLabel(entry)));
  if (!sources.length && item.lastImport) {
    const { sourceName: name, sheetName: sheet, rowNumber: row } = item.lastImport;
    sources.push(esc(sourceLabel({ name, sheet, row })));
  }
  const history = [...(item.priceHistory || [])].reverse().map(event => {
    const previous = event.before == null ? '' : moneyPerUnit(event.before, event.beforeUnit, event.beforeStatus, event.beforeCurrency || item.currency) + ' → ';
    const date = event.at && new Date(event.at);
    const label = [date && Number.isFinite(date.getTime()) ? date.toLocaleDateString('zh-CN') : '', eventNames[event.kind], event.reason || event.sourceName].filter(Boolean).join(' · ');
    return `${previous}${moneyPerUnit(event.price, event.unit, event.status, event.currency || item.currency)} <span class="text-slate-500">${esc(label)}</span>`;
  });
  function quoteLine(line) {
    const snapshots = (line.snapshots || []).map(snapshot => {
      const basis = [snapshot.applicableRegion, snapshot.edition, snapshot.lastImport?.sourceName].filter(Boolean).map(esc).join(' · ');
      return `定额快照 ${moneyPerUnit(snapshot.priceTotal, snapshot.unit, snapshot.priceStatus, snapshot.currency)}${basis ? ' · ' + basis : ''}`;
    });
    return [`清单单价 ${moneyPerUnit(line.unitPrice, line.unit, line.status, line.currency)}`, ...snapshots].join(' · ');
  }
  const projectRows = projects.map(line => routeButton('boq', { projectId: line.projectId, activeId: line.id, resetFilters: true },
    [line.projectName, line.name].filter(Boolean).join(' · ')) + ' · ' + quoteLine(line));
  const versionRows = versions.map(line => routeButton('boq', { projectId: line.projectId, versionId: line.versionId },
    [line.projectName, line.versionName, line.name].filter(Boolean).join(' · ')) + ' · ' + quoteLine(line));
  return `<section class="border-t border-slate-200 pt-3 text-sm leading-6 text-slate-600">
    <h3 class="font-semibold text-slate-800">来源与调价</h3>
    ${metadata.length ? `<p>${metadata.map(esc).join(' · ')}</p>` : ''}
    ${item.priceNote ? `<p>调价依据　${esc(item.priceNote)}</p>` : ''}
    ${item.copiedFromQuotaId ? '<p>由已有定额复制</p>' : ''}
    ${details('导入来源', sources)}
    ${details('单价记录', history)}
    ${!sources.length && !history.length && !metadata.length && !item.priceNote ? '<p class="text-slate-500">尚无来源和调价记录</p>' : ''}
    ${details('项目清单', projectRows)}
    ${details('已存报价版本', versionRows)}
  </section>`;
}
