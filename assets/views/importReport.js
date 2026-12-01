import { esc, fmtMoney } from '../utils/dom.js?v=6.15';

const actionLabels = { created: '新增', updated: '更新', reused: '复用', skipped: '跳过', error: '未写入', invalid: '校验排除',
  conflict: '身份冲突', uncertain: '待核对', rolled_back: '已回滚', committed: '已写入' };
const priceLabels = { uncertain: '价格待核对', created: '新增价格快照', skipped: '已有相同价格快照', pending: '价格待确认' };
const extraFields = { breakdown: '费用组成', priceStatus: '价格状态', priceMissing: '缺价标记', quotaItemIds: '关联定额',
  normalizedUnit: '计量单位', unitBase: '计价基数', tags: '标签', useBreakdown: '使用费用组成' };
const arg = value => esc(JSON.stringify(String(value)));
const valueText = value => typeof value === 'object' ? JSON.stringify(value) : String(value ?? '');

export function rowAction(row) {
  if (row.status === 'awaiting_write') return actionLabels[row.attemptedStatus] || '等待写入';
  const main = row.relationId && row.status === 'created' ? `新增套用关系 · 定额${actionLabels[row.quotaAction]}` : actionLabels[row.status] || '待核对';
  return [main, priceLabels[row.priceStatus]].filter(Boolean).join(' · ');
}

export function impactDetails(row, fields = [], choice = '', editable = true) {
  if (!row) return '';
  const notes = [];
  if (row.priceStatus && priceLabels[row.priceStatus]) {
    const quote = row.price && [fmtMoney(row.price.unitPrice, row.price.currency), row.price.priceDate, row.price.province, row.price.city].filter(Boolean).join(' · ');
    notes.push([priceLabels[row.priceStatus], quote].filter(Boolean).join(' · '));
  }
  if (row.quotaAction) notes.push(`定额${actionLabels[row.quotaAction]}，库内单价 ${row.oldPrice ?? '—'} → ${row.newPrice}`);
  if (row.basis) {
    const price = row.basis.priceStatus === 'missing' ? '待补价' : fmtMoney(row.basis.price, row.basis.currency);
    notes.push(`套用快照 ${[row.basis.applicableRegion, row.basis.edition, row.basis.feature, row.basis.unit, price].filter(Boolean).join(' · ')}`);
  }
  if (row.parentRowNumber) notes.push(`归属第 ${row.parentRowNumber} 行清单`);
  if (row.snapshotChanges) notes.push(`定额套用快照 ${row.snapshotChanges.before.length} 条 → ${row.snapshotChanges.after.length} 条`);
  if (row.children) notes.push(`替换 ${row.oldRelations.length} 条套用关系${row.oldRelations.length ? '（' + row.oldRelations.map(r => r.name).join('、') + '）' : ''}，新关联 ${row.children.length} 条${row.children.length ? '（第 ' + row.children.join('、') + ' 行）' : ''}`);
  for (const change of row.changes || []) {
    const label = extraFields[change.field] || fields.find(field => field.key === change.field)?.label || change.field;
    notes.push(`${label}：${valueText(change.before) || '空'} → ${valueText(change.after) || '空'}`);
  }
  const alternatives = row.alternatives || [];
  const staleChoice = choice && choice !== 'skip' && !alternatives.some(item => item.id === choice);
  const choices = editable && (alternatives.length || row.matchChoice) ? `<label class="mt-1 block">匹配目标 <select class="max-w-full border bg-white p-1" onchange="window.__aiImport.chooseMatch(${arg(row.id)},this.value)"><option value="">按当前资料匹配</option>${staleChoice ? `<option value="${esc(choice)}" selected disabled>上次所选已失效</option>` : ''}${alternatives.map(item => `<option value="${esc(item.id)}" ${choice === item.id ? 'selected' : ''}>${esc([item.code, item.name, item.applicableRegion, item.edition, item.feature, item.unit, item.price, item.currency, item.id].filter(v => v != null && v !== '').join(' · '))}</option>`).join('')}<option value="skip" ${choice === 'skip' ? 'selected' : ''}>跳过此行</option></select></label>` : '';
  return `<strong class="font-medium">${esc(actionLabels[row.status] || '待核对')}</strong>${notes.length ? `<div class="mt-1 text-slate-600">${notes.map(esc).join(' · ')}</div>` : ''}${choices}`;
}

export function impactSummary(report) {
  if (!report) return '';
  const d = report.domainResult, c = report.counts;
  let summary;
  if (report.targetType === 'project_boq') summary = `${report.mode === 'replace' ? '覆盖' : '追加'} · 替换 ${d.replaced || 0} 行 · 总价 ${fmtMoney(d.previousTotal, d.currency)} → ${fmtMoney(d.totalCost, d.currency)}`;
  else if (report.targetType === 'boq_quota_bundle') summary = `父清单新增 ${d.added || 0}、更新 ${d.updated || 0} · 套用关系写入 ${d.relationsAdded || 0} 条 · 库内定额新增 ${d.quotaAdded || 0}、更新 ${d.quotaUpdated || 0}`;
  else if (['material', 'equipment'].includes(report.targetType)) summary = `主数据新增 ${c.added}、更新 ${c.updated}、复用 ${c.duplicate} · 价格新增 ${d.counts?.pricesCreated || 0}、重复 ${d.counts?.pricesSkipped || 0}、待确认 ${c.pending}`;
  else summary = `新增 ${c.added} · 更新 ${c.updated} · 跳过 ${c.duplicate} · 身份冲突 ${c.conflict}`;
  return `<p id="unifiedImpact" aria-live="polite" class="mt-3 text-sm font-medium text-slate-800">写入影响　${esc(summary)}</p>`;
}

export function phaseControls(batch, busy) {
  if (!batch.phases) return '';
  const labels = { committed: '已写入', awaiting_write: '等待写入', rolled_back: '已回滚', partial_recovery: '待核对',
    pending: '待处理', done: '完成', failed: '失败' };
  return `<div class="mt-3 flex flex-wrap items-center gap-3 text-xs">${[['business','业务写入','重试写入'],['index','待检查索引','补建索引'],['folder','文件夹同步','补同步']].map(([key,title,button]) => {
    const status = batch.phases[key];
    if (!status || status === 'none') return '';
    const retry = ['pending','failed','awaiting_write','rolled_back'].includes(status);
    return `<span>${title} · ${esc(labels[status] || status)} ${retry ? `<button type="button" ${busy ? 'disabled' : ''} class="text-teal-700 underline" onclick="window.__aiImport.recover('${key}')">${button}</button>` : ''}</span>`;
  }).join('')}</div>`;
}
