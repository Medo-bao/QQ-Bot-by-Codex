import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { dataDirectory } from './config.ts';

function runtimeConfig(text: string): string {
  let section = '', multiline = '';
  return text.split('\n').filter(line => {
    if (!multiline) {
      const header = /^\s*\[([^\]]+)\]/.exec(line);
      if (header) section = header[1]!.trim();
      // These removed boolean settings generate startup errors in current Codex.
      const key = section === '' ? 'disable_response_storage|features\\.rmcp_client'
        : section === 'features' ? 'rmcp_client' : undefined;
      if (key && new RegExp(`^\\s*(?:${key})\\s*=\\s*(?:true|false)\\s*(?:#.*)?$`).test(line)) return false;
    }
    // Preserve multiline instruction strings even when they contain config examples.
    for (const match of line.matchAll(/(?<!\\)("""|''')/g)) {
      if (!multiline) multiline = match[1]!;
      else if (multiline === match[1]) multiline = '';
    }
    return true;
  }).join('\n');
}

/** A bot-owned home excludes the desktop's global AGENTS while retaining providers and tools. */
export function botCodexHome(desktopHistory?: string): string {
  const source = resolve(desktopHistory || process.env.CODEX_HOME || join(homedir(), '.codex'));
  const target = join(dataDirectory(), desktopHistory ? 'native-home' : 'codex-home');
  mkdirSync(target, { recursive: true, mode: 0o700 });
  if (source === target || ['AGENTS.md', 'AGENTS.override.md'].some(file => existsSync(join(target, file))))
    throw new Error('QQ 会话需要独立的指令目录，请检查 QQ 运行目录中的个人指令。');
  if (desktopHistory) {
    // Global AGENTS.md is loaded even with project_doc_max_bytes=0. Only the
    // histories, image outputs and their writer locks belong to the desktop.
    // Never replace a pre-existing directory or link pointing at another home.
    for (const name of ['sessions', 'archived_sessions', 'generated_images', 'thread-writer-locks']) {
      const original = join(source, name), link = join(target, name);
      mkdirSync(original, { recursive: true });
      if (!existsSync(link)) symlinkSync(original, link, process.platform === 'win32' ? 'junction' : 'dir');
      if (relative(realpathSync.native(original), realpathSync.native(link)))
        throw new Error(`QQ 原生会话的 ${name} 目录与当前 Codex 不匹配。`);
    }
  }
  // Refresh provider/settings configuration; instruction fields are overridden by CodexClient.
  const config = join(source, 'config.toml');
  if (existsSync(config)) writeFileSync(join(target, 'config.toml'), runtimeConfig(readFileSync(config, 'utf8')), { mode: 0o600 });
  // Seed the login and pick up newer desktop credentials for the same ChatGPT account.
  // Keep a newer bot login, or an explicitly selected different account, independent.
  for (const file of ['auth.json', '.credentials.json']) {
    const original = join(source, file), owned = join(target, file);
    if (!existsSync(original)) {
      if (desktopHistory && file === 'auth.json' && existsSync(owned)) throw new Error('桌面 Codex 登录状态已改变，请先检查桌面账号。');
      continue;
    }
    if (!existsSync(owned)) { copyFileSync(original, owned); continue; }
    if (file !== 'auth.json') continue;
    const desktop = JSON.parse(readFileSync(original, 'utf8'));
    const bot = JSON.parse(readFileSync(owned, 'utf8'));
    if (desktopHistory && (desktop.auth_mode !== bot.auth_mode || desktop.tokens?.account_id !== bot.tokens?.account_id))
      throw new Error('QQ 原生会话与桌面 Codex 的登录账号不同，已暂停使用。');
    if (desktopHistory && desktop.auth_mode !== 'chatgpt') { copyFileSync(original, owned); continue; }
    if (desktop.auth_mode === 'chatgpt' && bot.auth_mode === 'chatgpt' && desktop.tokens?.account_id &&
      desktop.tokens.account_id === bot.tokens?.account_id && Date.parse(desktop.last_refresh) > Date.parse(bot.last_refresh)) {
      copyFileSync(original, owned);
    }
  }
  for (const directory of ['skills', 'plugins']) {
    if (existsSync(join(source, directory)) && !existsSync(join(target, directory))) {
      symlinkSync(join(source, directory), join(target, directory), process.platform === 'win32' ? 'junction' : 'dir');
    }
  }
  return target;
}
