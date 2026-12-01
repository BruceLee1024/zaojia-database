import { QUOTA_COST_FIELDS } from '../utils/quotaBreakdown.js?v=6.15';
import { CURRENCY_OPTIONS } from '../utils/currency.js?v=6.15';
// 导入目标的统一字段定义与值转换。

const COMMON_NAME = ['项目名称', '清单名称', '工程名称', '名称', '项目内容', '工作内容描述'];
const COMMON_UNIT = ['计量单位', '单位', '计量'];
const currencyField = () => field('currency', '币种', ['币种','货币','货币代码'], 'text');
const quotaEditionFields = () => [
  field('applicableRegion', '适用地区', ['适用地区','地区'], 'text'),
  field('edition', '定额版本', ['定额版本','定额版次','版次','版本'], 'text'),
  currencyField(),
];

const SCHEMAS = {
  boq_quota_bundle: schema('boq_quota_bundle', '清单及定额组合', [
    field('layer', '层级', ['层级', '类型', '行类型', '数据类型'], 'text', true),
    field('sequence', '序号', ['序号', '顺序号'], 'text'),
    field('code', '编码', ['编码', '项目编码', '清单编码', '定额编码'], 'text'),
    field('name', '名称', COMMON_NAME, 'text', true),
    field('feature', '项目特征 / 工作内容 / 规格', ['项目特征', '工作内容', '规格', '特征描述'], 'text'),
    field('unit', '单位', COMMON_UNIT, 'unit', true),
    field('qty', '工程量', ['工程量', '工程数量', '数量', '定额工程量'], 'number'),
    field('unitPrice', '综合单价', ['综合单价', '单价'], 'money'),
    field('amount', '合价', ['合价', '金额', '总价'], 'money'),
    ...quotaCostFields(), field('unitBase', '计价基数', ['计价基数', '单位基数'], 'number'),
    field('specialty', '专业', ['适用专业','专业'], 'text'),
    ...quotaEditionFields(),
    field('taxRate', '税率', ['税率', '税率(%)'], 'percent'),
    field('note', '备注', ['备注', '说明'], 'text'),
  ]),
  project_boq: schema('project_boq', '项目工程量清单', [
    field('code', '清单编码', ['项目编码', '清单编码', '编码'], 'text'),
    field('name', '清单名称', COMMON_NAME, 'text', true),
    field('feature', '项目特征', ['项目特征', '项目特征描述', '特征描述', '清单描述', '特征'], 'text'),
    field('unit', '单位', COMMON_UNIT, 'unit', true),
    field('qty', '工程量', ['工程数量', '工程量', '数量', '计量数量'], 'number', true),
    field('unitPrice', '综合单价', ['综合单价', '清单单价', '单价'], 'money', false, { positiveContext: ['综合', '清单', '报价'], negativeContext: ['人工费', '材料费', '机械费', '运杂费'] }),
    field('amount', '合价', ['综合合价', '合价', '金额', '总价'], 'money', false, { negativeContext: ['人工费', '材料费', '机械费'] }),
    currencyField(),
    field('laborAmount', '其中人工费', ['定额人工费', '其中人工费', '人工费'], 'money', false, { positiveContext: ['其中', '定额'], negativeContext: ['单价'] }),
    field('machineAmount', '其中机械费', ['定额机械费', '其中机械费', '机械费'], 'money', false, { positiveContext: ['其中', '定额'], negativeContext: ['单价'] }),
    field('provisionalAmount', '暂估价', ['暂估价', '专业工程暂估价'], 'money'),
    field('process', '工艺段', ['工艺段', '工艺', '区域', '单体', '分部', '专业'], 'text', false, { inheritContext: true }),
    field('costCategory', '成本分类', ['成本分类', '费用分类', '工程分类', '分类', '类别'], 'text', false, { inheritContext: true }),
  ]),
  boq_library: schema('boq_library', '清单库', [
    field('major', '专业', ['专业', '适用专业'], 'text', false, { inheritContext: true }),
    field('code', '清单编码', ['清单编码', '项目编码', '编码'], 'text'),
    field('name', '清单名称', COMMON_NAME, 'text', true),
    field('feature', '项目特征', ['项目特征', '特征', '描述'], 'text'),
    field('unit', '单位', COMMON_UNIT, 'unit', true),
    field('defaultQty', '默认工程量', ['默认工程量', '工程量', '工程数量', '数量'], 'number'),
    field('scope', '适用范围', ['适用范围'], 'text'),
    field('structureGroup', '结构分组', ['结构分组', '费用分类'], 'text', false, { inheritContext: true }),
    field('quotaRefs', '关联定额', ['关联定额编码', '关联定额', '定额编码'], 'text'),
    field('quotaRelationData', '定额套用快照', ['定额套用快照'], 'text'),
    field('source', '来源', ['来源'], 'text'), field('version', '版本', ['版本'], 'text'), field('note', '备注', ['备注', '说明'], 'text'),
  ]),
  quota: schema('quota', '常用定额', [
    field('code', '定额编码', ['定额编码', '子目编码', '编码'], 'text'),
    field('category', '分类', ['分类','定额分类'], 'text'),
    field('specialty', '专业', ['专业', '适用专业'], 'text', false, { inheritContext: true }),
    field('name', '清单名称', COMMON_NAME, 'text', true),
    field('feature', '项目特征', ['项目特征', '特征描述', '特征'], 'text'),
    field('work', '工作内容', ['工作内容', '工作内容描述'], 'text'),
    field('rule', '工程量计算规则', ['工程量计算规则', '计算规则'], 'text'),
    field('unit', '单位', COMMON_UNIT, 'unit'),
    field('priceTotal', '综合单价', ['综合单价', '清单单价', '单价'], 'money', false, { negativeContext: ['人工费', '材料费', '机械费'] }),
    field('unitBase', '计价基数', ['计价基数','单位基数'], 'number'),
    field('useBreakdown', '启用人材机拆分', ['启用人材机拆分','启用拆分'], 'text'),
    ...quotaCostFields(),
    field('tags', '关键词标签', ['关键词标签','关键词','标签'], 'text'),
    field('source', '定额来源', ['定额来源','依据文件'], 'text'), ...quotaEditionFields(),
    field('priceNote', '调价依据', ['调价依据'], 'text'),
    field('breakdownOrigin', '分项依据', ['分项依据'], 'text'),
  ]),
  material: resourceSchema('material', '材料'),
  equipment: resourceSchema('equipment', '设备'),
};

export function getImportSchema(targetType) {
  const value = SCHEMAS[targetType];
  if (!value) throw new Error('不支持的导入目标');
  return { ...value, fields: value.fields.map(item => ({ ...item, aliases: [...item.aliases] })) };
}

export function listImportSchemas() {
  return Object.values(SCHEMAS).map(item => ({ key: item.key, label: item.label }));
}

export function normalizeImportValue(value, kind = 'text') {
  if (kind === 'number' || kind === 'money' || kind === 'percent') return normalizeImportNumber(value, { percent: kind === 'percent' });
  if (kind === 'boolean') return normalizeImportBoolean(value);
  if (kind === 'date') return normalizeImportDate(value);
  return String(value ?? '').replace(/\r\n?/g, '\n').trim();
}

const currencyMarkers = /(?<![a-z])(?:CNY|RMB|USD|AED|IQD|EGP|EUR|GBP|JPY|HKD|AUD|CAD|SGD|INR)(?![a-z])|阿联酋迪拉姆|伊拉克第纳尔|埃及镑|人民币|美元|欧元|英镑|日元|港元|元|[¥$€£]/gi;
const currencyByMarker = new Map([
  ...CURRENCY_OPTIONS.map(({ label, code }) => [label, code]),
  ['RMB', 'CNY'], ['元', 'CNY'], ['¥', 'CNY'], ['$', 'USD'], ['€', 'EUR'], ['£', 'GBP'],
  ['欧元', 'EUR'], ['英镑', 'GBP'], ['日元', 'JPY'], ['港元', 'HKD'],
]);

export function importCurrencyMarkers(value) {
  const markers = String(value ?? '').normalize('NFKC').match(currencyMarkers) || [];
  return markers.map(marker => currencyByMarker.get(marker.toUpperCase()) || marker.toUpperCase());
}

export function stripImportCurrency(value) {
  return String(value ?? '').normalize('NFKC').replace(currencyMarkers, ' ');
}

export function hasImportNumber(value) {
  const text = String(value ?? '').normalize('NFKC').trim();
  return Boolean(text) && !/^(?:-|--|—|–|无|n\/?a)$/i.test(text);
}

export function normalizeImportNumber(value, { percent = false, fallback = 0, allowPercent = true } = {}) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'number') return Number.isFinite(value) ? value : fallback;
  if (!hasImportNumber(value)) return fallback;
  let text = stripImportCurrency(value).trim().replace(/^−/, '-');
  const negative = /^\(.*\)$/.test(text);
  if (negative) text = text.slice(1, -1).trim();
  const hasPercent = text.endsWith('%');
  if (hasPercent && !allowPercent) return fallback;
  if (hasPercent) text = text.slice(0, -1).trim();
  if (!/^[+-]?(?:(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(text)) return fallback;
  let number = Number(text.replaceAll(',', ''));
  if (!Number.isFinite(number)) return fallback;
  if (negative) number = -Math.abs(number);
  if (percent || hasPercent) number /= 100;
  return number;
}

export function normalizeImportBoolean(value) {
  const text = String(value ?? '').trim().toLowerCase();
  return ['1', 'true', 'yes', '是', '含税', '启用'].includes(text);
}

export function normalizeImportDate(value) {
  if (value instanceof Date && !Number.isNaN(value.valueOf())) return value.toISOString().slice(0, 10);
  if (typeof value === 'number' && value > 20000) return new Date(Date.UTC(1899, 11, 30 + value)).toISOString().slice(0, 10);
  const text = String(value ?? '').trim().replace(/[年/.]/g, '-').replace(/月/g, '-').replace(/日/g, '').replace(/-+/g, '-');
  const match = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(text);
  return match ? `${match[1]}-${match[2].padStart(2, '0')}-${match[3].padStart(2, '0')}` : text;
}

function resourceSchema(key, label) {
  return schema(key, `${label}库`, [
    field('code', `${label}编码`, ['编码', `${label}编码`, 'code'], 'text'),
    field('category', '分类', ['分类', `${label}分类`, 'category'], 'text', false, { inheritContext: true }),
    field('name', `${label}名称`, [`${label}名称`, '名称', 'name'], 'text', true),
    field('specModel', '规格型号', ['规格型号', '规格', '型号', 'specModel'], 'text'),
    field('unit', '单位', COMMON_UNIT, 'unit', true),
    field('brand', '品牌', ['品牌', 'brand'], 'text'),
    field('manufacturer', '生产厂家', ['生产厂家', '制造商', 'manufacturer'], 'text'),
    field('standard', '执行标准', ['执行标准', '标准', 'standard'], 'text'),
    field('processStage', '工艺段', ['工艺段', 'processStage'], 'text'),
    field('tags', '标签', ['标签', 'tags'], 'text'),
    field('status', '状态', ['状态', 'status'], 'text'),
    field('note', '备注', ['备注', '说明', 'note'], 'text'),
    field('unitPrice', '单价', ['单价', '不含税单价', '含税单价', '价格', 'unitPrice'], 'money'),
    field('priceDate', '价格日期', ['价格日期', '日期', 'priceDate'], 'date'),
    field('validFrom', '生效日期', ['生效日期', 'validFrom'], 'date'),
    field('validTo', '失效日期', ['失效日期', 'validTo'], 'date'),
    field('province', '省份', ['省', '省份', '地区', '区域', 'province', 'region'], 'text'),
    field('city', '城市', ['市', '城市', 'city'], 'text'),
    field('district', '区县', ['区县', '区', 'district'], 'text'),
    field('sourceType', '价格来源', ['价格来源', '来源类型', 'sourceType'], 'text'),
    field('priceBasis', '价格口径', ['价格口径', '口径', 'priceBasis'], 'text'),
    field('taxIncluded', '含税', ['含税', '是否含税', 'taxIncluded'], 'boolean'),
    field('taxRate', '税率', ['税率', '税率(%)', 'taxRate'], 'percent'),
    field('supplier', '供应商', ['供应商', 'supplier'], 'text'),
    field('installationScope', '安装范围', ['安装范围', 'installationScope'], 'text'),
    field('base', '基础价', ['基础价', 'base'], 'money'),
    field('freight', '运杂费', ['运杂费', '运费', 'freight'], 'money'),
    field('installation', '安装费', ['安装费', 'installation'], 'money'),
    field('commissioning', '调试费', ['调试费', 'commissioning'], 'money'),
    field('priceNote', '价格备注', ['价格备注', 'priceNote'], 'text'),
  ]);
}

function schema(key, label, fields) { return { key, label, fields }; }
function field(key, label, aliases, kind, required = false, extra = {}) { return { key, label, aliases, kind, required, ...extra }; }

function quotaCostFields() {
  return Object.entries(QUOTA_COST_FIELDS).map(([key, label]) => field(key, label, [label, label.endsWith('费') ? label : label + '费'], 'money'));
}
