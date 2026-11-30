export const QUOTA_COST_FIELDS = { labor: '人工', material: '材料', equipment: '设备', machine: '机械', management: '管理费', profit: '利润', risk: '风险' };
export const QUOTA_BREAKDOWN_KEYS = Object.values(QUOTA_COST_FIELDS);

export function normalizeQuotaBreakdown(breakdown = {}) {
  return Object.fromEntries(QUOTA_BREAKDOWN_KEYS.map(key => [key, finiteNumber(breakdown?.[key])]));
}

function finiteNumber(value) {
  const number = Number(value || 0);
  return Number.isFinite(number) ? number : 0;
}
