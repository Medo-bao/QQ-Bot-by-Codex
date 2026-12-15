import { cp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { resolve } from 'node:path';

const output = resolve('release/codex-qqbot');
await mkdir(output, { recursive: true });
for (const path of ['plugin.json', 'mcp.json']) await rm(resolve(output, path), { force: true });
for (const path of ['.codex-plugin', 'skills', 'assets', 'LICENSE', 'README.md', 'README_EN.md', 'CHANGELOG.md', 'CHANGELOG_EN.md']) {
  await cp(resolve(path), resolve(output, path), { recursive: true, force: true });
}
// Use the working runtime for the Windows local marketplace. A PATH shim can exit before the MCP handshake.
const mcp = JSON.parse(await readFile('.mcp.json', 'utf8'));
if (process.platform === 'win32') mcp.mcpServers.qqbot.command = process.execPath;
await writeFile(resolve(output, '.mcp.json'), JSON.stringify(mcp, null, 2) + '\n');
await mkdir(resolve(output, 'docs'), { recursive: true });
await cp(resolve('docs/UPSTREAM_PORTS.md'), resolve(output, 'docs/UPSTREAM_PORTS.md'));
await mkdir(resolve(output, 'dist'), { recursive: true });
for (const path of ['cli.js', 'package.json', 'settings.html']) await cp(resolve('dist', path), resolve(output, 'dist', path));
const pkg = JSON.parse(await readFile('package.json', 'utf8'));
await writeFile(resolve(output, 'package.json'), JSON.stringify({ name: pkg.name, version: pkg.version, private: true, type: 'module' }, null, 2) + '\n');
console.log(output);
