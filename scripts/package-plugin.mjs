import { copyFile, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';

const output = resolve('release/codex-qqbot');
await mkdir(output, { recursive: true });
for (const path of ['plugin.json', 'mcp.json']) await rm(resolve(output, path), { force: true });
// Share only runtime files and public documentation. Local assets can contain
// private instructions and screenshots, even in a previously built directory.
const files = [
  '.codex-plugin/plugin.json', 'skills/qqbot/SKILL.md', 'skills/qqbot/agents/openai.yaml',
  'assets/icons/qq_logo.svg', 'assets/icons/qqbot_logo.svg', 'LICENSE', 'README.md', 'README_EN.md',
  // Documentation uses these four public demo captures only.
  'assets/readme/conversation.png', 'assets/readme/connect.png',
  'assets/readme/owner.png', 'assets/readme/dispatch.png',
  'CHANGELOG.md', 'CHANGELOG_EN.md', 'dist/cli.js', 'dist/package.json', 'dist/settings.html',
];
for (const path of files) {
  const destination = resolve(output, path);
  await mkdir(dirname(destination), { recursive: true });
  await copyFile(resolve(path), destination);
}
// Portable packages must not include the packager's local installation paths.
const mcp = JSON.parse(await readFile('.mcp.json', 'utf8'));
if (mcp.mcpServers.qqbot.command !== 'node') throw new Error('The portable plugin must use node from PATH.');
await writeFile(resolve(output, '.mcp.json'), JSON.stringify(mcp, null, 2) + '\n');
const pkg = JSON.parse(await readFile('package.json', 'utf8'));
await writeFile(resolve(output, 'package.json'), JSON.stringify({ name: pkg.name, version: pkg.version, private: true, type: 'module' }, null, 2) + '\n');
console.log(output);
if (process.argv.includes('--zip')) {
  const archive = resolve('release', 'qqbot-local-' + pkg.version + '.zip');
  const entries = ['INSTALL.md', '.agents/plugins/marketplace.json', 'scripts/install.ps1',
    ...[...files, '.mcp.json', 'package.json'].map(path => 'release/codex-qqbot/' + path)];
  if (process.platform === 'win32') {
    execFileSync('tar.exe', ['-a', '-cf', archive, ...entries], { windowsHide: true });
  } else {
    // zip updates existing archives in place. Start a new archive instead.
    await rm(archive, { force: true });
    execFileSync('zip', ['-q', archive, ...entries]);
  }
  console.log(archive);
}
