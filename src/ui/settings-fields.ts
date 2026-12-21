export const efforts: Record<string, string> = { minimal: '最低', low: '低', medium: '中', high: '高', xhigh: '极高', max: '最高', ultra: '超高' };
export type Field = { path: string; label: string; kind?: 'boolean' | 'number' | 'textarea' | 'lines' | 'select' | 'json'; options?: string[]; help?: string; wide?: boolean; list?: string; nullable?: boolean; min?: number; max?: number };

export const labels: Record<string, string> = { '': '跟随默认', http: 'HTTP 流式（稳定优先）', auto: '由 Codex 自动选择', enabled: '允许', live: '实时搜索', cached: '缓存搜索', indexed: '索引搜索', allowlist: '仅白名单', open: '开放', disabled: '关闭', 'on-request': '由 Codex 请求确认', untrusted: '不可信操作需要确认', never: '不请求确认', user: '由我批准', auto_review: 'Codex 自动审核', 'workspace-write': '可写工作目录', 'read-only': '只读', 'danger-full-access': '完全访问' };
Object.assign(labels, efforts);
labels.codex = 'Codex 内置';
labels.api = 'OpenAI 图片 API';
labels.inherit = '跟随文件发送设置';
labels.automatic = '自动发图';
labels.manual = '按需发图';
labels.queue = '全部排队';
labels.steer = '同用户引导，其他人排队';
export const get = (object: any, path: string): any => path.split('.').reduce((value, key) => value?.[key], object);
export const set = (object: any, path: string, value: any) => { const keys = path.split('.'); const final = keys.pop()!; const owner = keys.reduce((value, key) => value[key] ||= {}, object); owner[final] = value; };

export function field(spec: Field, object: any, changed: () => void): HTMLElement {
  const label = document.createElement('label');
  label.className = `field ${spec.wide ? 'wide' : ''} ${spec.kind === 'boolean' ? 'toggle' : ''}`;
  if (['textarea', 'lines', 'json'].includes(spec.kind || '') || (spec.wide && spec.kind !== 'boolean')) label.classList.add('stacked');
  const title = document.createElement('span'); title.textContent = spec.label; label.append(title);
  let input: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
  if (['textarea', 'lines', 'json'].includes(spec.kind || '')) input = document.createElement('textarea');
  else if (spec.kind === 'select') {
    input = document.createElement('select');
    for (const value of spec.options || []) { const option = document.createElement('option'); option.value = value; option.textContent = spec.path === 'preset' && value ? value : labels[value] || value; input.append(option); }
  } else { input = document.createElement('input'); input.type = spec.kind === 'boolean' ? 'checkbox' : spec.kind === 'number' ? 'number' : 'text'; }
  input.setAttribute('data-field', spec.path);
  if (spec.min !== undefined) { input.setAttribute('min', String(spec.min)); if (!spec.nullable) input.setAttribute('required', ''); }
  if (spec.max !== undefined) input.setAttribute('max', String(spec.max));
  if (spec.list) input.setAttribute('list', spec.list);
  const value = get(object, spec.path);
  if (spec.kind === 'boolean') (input as HTMLInputElement).checked = Boolean(value);
  else input.value = spec.kind === 'lines' ? (value || []).join('\n') : spec.kind === 'json' ? JSON.stringify(value || {}, null, 2) : String(value ?? '');
  input.addEventListener('input', () => {
    try {
      const value = spec.kind === 'boolean' ? (input as HTMLInputElement).checked : spec.kind === 'number' ? (spec.nullable && input.value === '' ? null : Number(input.value))
        : spec.kind === 'lines' ? input.value.split(/\r?\n/).map((item) => item.trim()).filter(Boolean) : spec.kind === 'json' ? JSON.parse(input.value) : input.value;
      input.setCustomValidity(''); set(object, spec.path, value); changed();
    } catch { input.setCustomValidity('请输入合法的 JSON。'); changed(); }
  });
  label.append(input);
  if (spec.help) { const help = document.createElement('small'); help.textContent = spec.help; label.append(help); }
  if (spec.kind === 'textarea') {
    const count = document.createElement('span'); count.className = 'text-count';
    const update = () => { count.textContent = input.value.length.toLocaleString('zh-CN') + ' 字符'; };
    input.addEventListener('input', update); update();
    title.append(count);
  }
  return label;
}
