import type { BotConfig } from '../config.ts';
import { icon } from './icons.ts';

export const roleTitle = (role: string) => role === 'owner' ? '主用户' : role === 'group' ? '群聊 · 受限'
  : role === 'guest' ? '普通用户 · 受限' : role === 'trusted' ? '名单授权' : '全部开放 · 按会话设置';

type Access = BotConfig['access'];
type Scope = 'c2c' | 'group';
type Session = { scope: Scope; peerId: string; name?: string };
type Sender = { senderId: string };
const byId = (id: string) => document.getElementById(id)!;
const field = (key: keyof Access) => document.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[data-field="access.${key}"]`)!;

// Keep the checklist and the manual editor on the same settings draft, including
// entries that have not sent a message since the last restart.
export function renderPermissionPolicy(access: Access, sessions: Session[] = [], recent: Record<string, Sender> = {}, changed: () => void) {
  const mode = access.permissionMode;
  const ownerId = access.ownerId.trim();
  const hint = byId('policyHint');
  const owner = field('ownerId');
  owner.placeholder = '尚未指定主用户';
  owner.setCustomValidity(ownerId.length > 128 || /\s/.test(ownerId) ? '请填写一个完整的私聊 OpenID。' : '');
  for (const key of ['permissionUsers', 'permissionGroups'] as const) {
    const input = field(key);
    input.placeholder = '每行一个 OpenID';
    input.setCustomValidity(access[key].some(id => id.length > 128 || /\s/.test(id)) ? '请每行填写一个完整的 OpenID。' : '');
  }
  for (const radio of document.querySelectorAll<HTMLInputElement>('input[name="permissionMode"]')) {
    radio.checked = radio.value === mode;
    radio.onchange = () => {
      if (!radio.checked) return;
      access.permissionMode = radio.value as Access['permissionMode'];
      renderPermissionPolicy(access, sessions, recent, changed);
      changed();
    };
  }
  byId('permissionOwner').hidden = mode === 'open' && owner.validity.valid;
  const invalidList = !field('permissionUsers').validity.valid || !field('permissionGroups').validity.valid;
  byId('customPolicy').hidden = mode !== 'allowlist' && !invalidList;
  hint.dataset.warning = String(mode === 'open');
  const description = mode === 'open'
    ? '所有通过消息准入的私聊和群聊都可使用各自的会话权限，包括已配置的完全访问权限。'
    : mode === 'allowlist' ? '主用户和下方选中的会话可以使用本机权限。其他获准会话仅可聊天和查询状态。'
    : ownerId ? '仅主用户私聊可以使用本机权限。其他私聊和所有群聊仅可聊天和查询状态。'
    : '尚未指定主用户。当前所有获准会话仅可聊天和查询状态。';
  if (hint.textContent !== description) hint.textContent = description;
  if (mode !== 'allowlist' && !invalidList) return;

  const candidates = new Map<string, Session>();
  const add = (scope: Scope, peerId: string, name?: string) => {
    const key = scope + ':' + peerId;
    if (peerId && !candidates.has(key)) candidates.set(key, { scope, peerId, name });
  };
  for (const item of sessions) add(item.scope, item.peerId, item.name);
  for (const [target, sender] of Object.entries(recent)) {
    if (target === 'c2c:' + sender.senderId) add('c2c', sender.senderId);
    if (target.startsWith('group:')) add('group', target.slice(6));
  }
  for (const id of [ownerId, ...access.c2cAllow, ...access.permissionUsers]) add('c2c', id);
  for (const id of [...access.groupAllow, ...access.permissionGroups]) add('group', id);

  const list = byId('policyChoices');
  const users = new Set(access.permissionUsers);
  if (ownerId) users.add(ownerId);
  byId('policyCount').textContent = `${users.size} 个私聊 · ${new Set(access.permissionGroups).size} 个群聊`;
  list.hidden = !candidates.size;
  const rows = new Map(Array.from(list.children, node => [(node as HTMLElement).dataset.key, node as HTMLLabelElement]));
  for (const [key, { scope, peerId, name }] of candidates) {
    const group = scope === 'group';
    const primary = !group && peerId === ownerId;
    const ids = group ? 'permissionGroups' : 'permissionUsers';
    const rule = group ? access.groupMode : access.c2cMode;
    const admitted = rule === 'open' || rule === 'allowlist' && (group ? access.groupAllow : access.c2cAllow).includes(peerId);
    let row = rows.get(key);
    if (!row) {
      row = document.createElement('label');
      row.dataset.key = key;
      row.innerHTML = `${icon(group ? 'group' : 'user')}<span></span><small></small><input type="checkbox">`;
      list.append(row);
    }
    rows.delete(key);
    const label = name && name !== peerId ? name : group ? '群聊' : '私聊';
    row.title = (group ? '群聊' : '私聊') + ' · ' + peerId;
    row.querySelector('span')!.textContent = label + ' · ' + (peerId.length > 10 ? '…' + peerId.slice(-6) : peerId);
    row.querySelector('small')!.textContent = [primary && '主用户', !admitted && '未准入'].filter(Boolean).join(' · ');
    const box = row.querySelector('input')!;
    box.disabled = primary;
    box.checked = primary || access[ids].includes(peerId);
    box.onchange = () => {
      const selection = new Set(access[ids]);
      if (box.checked) selection.add(peerId);
      else selection.delete(peerId);
      const input = field(ids);
      input.value = [...selection].join('\n');
      input.dispatchEvent(new Event('input'));
    };
  }
  for (const row of rows.values()) row.remove();
}
