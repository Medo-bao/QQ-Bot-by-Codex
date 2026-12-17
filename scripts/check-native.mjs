// Real Codex, isolated desktop data, loopback-only model responses and an in-memory QQ peer.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, isAbsolute, resolve } from 'node:path';
import { CodexClient, configSchema, ConfigStore, DesktopTasks, migrateNative, QQBridge, SessionStore } from '../dist/index.js';

const home = await mkdtemp(join(tmpdir(), 'qqbot-native-test-'));
const directory = join(home, 'qqbot'), cwd = join(home, 'project');
for (const name of ['CODEX_SQLITE_HOME', 'CODEX_THREAD_ID', 'CODEX_SESSION_ID', 'CODEX_APP_TOOLS_PIPE_PATH',
  'OPENAI_API_KEY', 'CODEX_API_KEY', 'OPENAI_BASE_URL']) delete process.env[name];
// A background marketplace fetch can outlive the fixture app-server and lock
// its temporary home on Windows. This test uses only its local model and tools.
Object.assign(process.env, { CODEX_HOME: home, QQBOT_DATA_DIR: directory, NO_PROXY: 'localhost,127.0.0.1',
  GIT_ALLOW_PROTOCOL: 'file', GIT_TERMINAL_PROMPT: '0' });

const requests = [], replies = [];
const model = createServer(async (request, response) => {
  if (request.method !== 'POST' || !request.url.endsWith('/responses')) {
    response.writeHead(404).end(); return;
  }
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const body = JSON.parse(Buffer.concat(chunks).toString());
  const n = requests.push(body);
  const item = { type: 'message', role: 'assistant', phase: 'final_answer', id: 'msg_' + n, status: 'completed',
    content: [{ type: 'output_text', text: 'local answer ' + n, annotations: [] }] };
  const result = { id: 'resp_' + n, model: body.model, object: 'response', status: 'completed', output: [item],
    usage: { input_tokens: 12, output_tokens: 5, total_tokens: 17 } };
  response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  let sequence = 0;
  const event = (type, data) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data, sequence_number: sequence++ })}\n\n`);
  event('response.created', { response: { ...result, status: 'in_progress', output: [] } });
  event('response.output_item.added', { output_index: 0, item: { ...item, status: 'in_progress', content: [] } });
  event('response.output_text.delta', { item_id: item.id, output_index: 0, content_index: 0, delta: item.content[0].text });
  event('response.output_item.done', { output_index: 0, item });
  event('response.completed', { response: result });
  response.end();
});

const logger = { info() {}, warn: console.warn, error: console.error, debug() {} };
const qq = { async connect() {}, close() {}, async sendMarkdown(_, text) { replies.push(text); return { id: randomUUID() }; } };
let config = configSchema.parse({ appId: 'offline', cwd, modelProvider: 'fixture', nativeConversations: false, streaming: false,
  approvalPolicy: 'never', sandbox: 'read-only', webSearch: 'disabled', access: { groupMode: 'allowlist', groupAllow: ['test', 'other'], c2cAllow: ['alice'] }, taskFeedback: false });
const create = () => new QQBridge(config, directory, qq, new CodexClient(config, logger), logger);
let bridge, desktop;
const send = async text => {
  await bridge.handleMessage({ target: { scope: 'group', targetId: 'test', replyUserId: 'alice', msgId: randomUUID() },
    text, senderId: 'alice', shouldAnswer: true, attachments: [] });
  return bridge.status().sessions[0];
};
try {
  await new Promise((resolve, reject) => model.once('error', reject).listen(0, '127.0.0.1', resolve));
  await mkdir(directory);
  await mkdir(cwd);
  for (const dir of [home, cwd]) await writeFile(join(dir, 'AGENTS.md'), 'PRIVATE_INSTRUCTIONS_FOR_TEST');
  await writeFile(join(home, 'config.toml'), `model = "gpt-5.4"
model_provider = "fixture"
[model_providers.fixture]
name = "offline-test"
base_url = "http://127.0.0.1:${model.address().port}/v1"
wire_api = "responses"
requires_openai_auth = false
request_max_retries = 0
stream_max_retries = 0
`);
  const store = new ConfigStore(directory);
  store.update(config);
  bridge = create();
  await bridge.start();
  await bridge.manageSession('group', 'test', 'rename', { name: 'Test' });
  const first = await send('first');
  assert.ok(!first.native && first.threadId && !first.lastError, first.lastError);
  await bridge.close();
  const original = await readFile(join(directory, 'sessions.json'), 'utf8');
  const planned = await migrateNative(store, 'plan', logger);
  assert.equal(planned.active, 1);
  assert.equal(planned.turns, 1);
  assert.equal(await readFile(join(directory, 'sessions.json'), 'utf8'), original);
  const mapped = await migrateNative(store, 'apply', logger);
  assert.equal(mapped.active, 1);
  assert.equal((await migrateNative(store, 'apply', logger)).active, 0);
  config = store.read();
  assert.equal(config.nativeConversations, true);
  bridge = create();
  await bridge.start();
  const second = await send('second');
  assert.equal(second.threadId, first.threadId);
  assert.equal(second.native, true);
  assert.deepEqual(replies, ['local answer 1', 'local answer 2']);
  assert.equal(requests.length, 2);
  assert.match(JSON.stringify(requests[1].input), /local answer 1/);
  for (const request of requests) {
    assert.doesNotMatch(JSON.stringify(request), /PRIVATE_INSTRUCTIONS_FOR_TEST/);
    assert.ok(request.tools.some(tool => tool.name === 'qqbot_send_file'));
  }

  // An independent client must be able to find and take over the original history.
  desktop = new CodexClient({ ...config, desktopHome: home, responsesTransport: 'auto' }, logger);
  await desktop.start();
  const { sectionId, projectId } = JSON.parse(await readFile(join(directory, 'native-section.json'), 'utf8'));
  const { data } = await desktop.call('threadSection/list', { limit: 100 });
  assert.deepEqual(data.filter(section => section.name === 'QQ Bot').map(section => section.id), [sectionId]);
  const threads = await desktop.call('thread/list', { sectionId, limit: 20, modelProviders: [],
    sourceKinds: ['appServer', 'cli', 'vscode', 'unknown'] });
  assert.deepEqual(threads.data.map(thread => [thread.id, thread.name]), [[first.threadId, '群聊 · Test']]);
  const { thread } = await desktop.call('thread/read', { threadId: first.threadId, includeTurns: true });
  assert.ok(projectId);
  assert.equal(thread.projectId, projectId);
  assert.equal((await desktop.call('project/read', { projectId })).project.name, 'QQ Bot');
  const rollout = relative(await realpath(join(home, 'sessions')), await realpath(thread.path));
  assert.ok(!isAbsolute(rollout) && !rollout.startsWith('..'));
  assert.deepEqual(thread.turns.map(turn => turn.status), ['completed', 'completed']);
  const resumed = await desktop.call('thread/resume', { threadId: first.threadId, excludeTurns: true, cwd,
    sandbox: 'read-only', approvalPolicy: 'never' });
  assert.equal(resumed.thread.id, first.threadId);
  assert.match((await send('busy')).lastError, /桌面端仍在使用|正在 Codex/);
  assert.equal(requests.length, 2);
  await desktop.close();
  desktop = undefined;
  await bridge.handleMessage({ target: { scope: 'group', targetId: 'other', replyUserId: 'alice', msgId: randomUUID() },
    text: 'new group', senderId: 'alice', shouldAnswer: true, attachments: [] });
  const other = bridge.status().sessions.find(session => session.peerId === 'other');
  assert.ok(other.native && other.threadId !== first.threadId && !other.sidebarError && !other.lastError);
  assert.equal((await bridge.client.desktop().call('thread/read', { threadId: other.threadId, includeTurns: false })).thread.projectId, projectId);
  assert.equal(requests.length, 3);
  assert.ok(!JSON.stringify(requests[2].input).includes('local answer 1'));
  // Restricted QQ input must still work while an independent desktop owns the writer.
  await bridge.close();
  config = store.update({ access: { isolateRoles: true, ownerId: 'alice' } });
  bridge = create();
  await bridge.start();
  desktop = new CodexClient({ ...config, desktopHome: home, responsesTransport: 'auto' }, logger);
  await desktop.start();
  await desktop.call('thread/resume', { threadId: first.threadId, excludeTurns: true, cwd,
    sandbox: 'read-only', approvalPolicy: 'never' });
  const deferred = await send('while desktop is open');
  assert.equal(deferred.lastError, undefined);
  assert.equal(deferred.pendingSync, true);
  assert.equal(deferred.role, 'group');
  assert.equal(deferred.threadId, first.threadId);
  assert.equal(requests.length, 4);
  assert.match(JSON.stringify(requests[3].input), /local answer 2/);
  assert.doesNotMatch(JSON.stringify(requests[3].tools), /"name":"(shell|exec_command|qqbot_send_file)"/);
  await desktop.close(); desktop = undefined;
  const synced = await send('after release');
  assert.equal(synced.lastError, undefined);
  assert.equal(synced.pendingSync, false);
  assert.equal(synced.threadId, first.threadId);
  assert.equal(requests.length, 5);
  assert.ok(requests[4].input.some(item => item.role === 'assistant' && JSON.stringify(item).includes('local answer 4')));
  assert.equal(requests[4].input.filter(item => item.role === 'user' && item.content?.some(part =>
    part.text?.startsWith('[QQ Bot 同步 ') && part.text.includes('while desktop is open'))).length, 1);
  assert.equal(replies.filter(t => t === 'local answer 4').length, 1);
  // A policy edit must keep the native ID without sending a migration turn.
  bridge.applyThreadSettings(store.update({ access: { permissionMode: 'allowlist', permissionGroups: ['test'] } }));
  const granted = await send('listed group');
  assert.equal(granted.lastError, undefined);
  assert.equal(granted.role, 'trusted');
  assert.equal(granted.threadId, first.threadId);
  assert.equal(bridge.status().sessions.find(peer => peer.peerId === 'other').role, 'group');
  bridge.applyThreadSettings(store.update({ access: { permissionMode: 'owner' } }));
  const revoked = await send('removed from list');
  assert.equal(revoked.lastError, undefined);
  assert.equal(revoked.role, 'group');
  assert.equal(revoked.threadId, first.threadId);
  assert.doesNotMatch(JSON.stringify(requests[6].tools), /"name":"(shell|exec_command)"/);
  assert.equal(requests.length, 7);
  await bridge.close();
  bridge = undefined;
  await migrateNative(store, 'rollback', logger);
  const sessions = new SessionStore(directory);
  assert.equal(sessions.get('offline:group:test').threadId, first.threadId);
  assert.ok(!sessions.get('offline:group:test').nativeThreadIds?.includes(first.threadId));
  assert.ok(sessions.get('offline:group:other').nativeThreadIds.includes(other.threadId));
  assert.equal(store.read().nativeConversations, false);
  const jobs = new DesktopTasks(directory, logger, async () => {}, () => true);
  try { await assert.rejects(jobs.read(first.threadId), /QQ 聊天/); } finally { jobs.close(); }
  // Exercise a fresh isolated thread on the real app server, including a cold
  // tool-catalog change in both directions while the QQ transport stays live.
  config = store.update({ appId: 'offline-role-switch', access: { permissionMode: 'owner' } });
  bridge = create();
  await bridge.start();
  const isolated = await send('restricted by default');
  assert.equal(isolated.lastError, undefined);
  assert.equal(isolated.native, false);
  assert.ok(!requests.at(-1).tools.some(tool => tool.name === 'qqbot_send_file'));
  // Import completed pairs without generating a turn. A cold resume must keep
  // both messages and the bot policy, even with the desktop SQLite root set.
  const marker = randomUUID();
  const requestCount = requests.length;
  await bridge.client.call('thread/inject_items', { threadId: isolated.threadId, items: [
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'question-' + marker }] },
    { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'answer-' + marker }] },
  ] });
  await bridge.close();
  assert.equal(requests.length, requestCount);
  process.env.CODEX_SQLITE_HOME = home;
  try {
    bridge = create();
    await bridge.start();
    const resumed = await send('continue after a cold restore');
    assert.equal(resumed.lastError, undefined);
    assert.equal(resumed.threadId, isolated.threadId);
    assert.equal(requests.length, requestCount + 1);
    const input = JSON.stringify(requests.at(-1).input);
    for (const prefix of ['question-', 'answer-']) assert.equal(input.split(prefix + marker).length, 2);
    assert.ok(!input.includes('PRIVATE_INSTRUCTIONS_FOR_TEST'));
  } finally { delete process.env.CODEX_SQLITE_HOME; }
  for (const mode of ['allowlist', 'owner']) {
    bridge.applyThreadSettings(store.update({ access: { permissionMode: mode, permissionGroups: ['test'] } }));
    const next = await send('verify ' + mode);
    assert.equal(next.lastError, undefined);
    assert.equal(next.threadId, isolated.threadId);
    assert.equal(requests.at(-1).tools.some(tool => tool.name === 'qqbot_send_file'), mode === 'allowlist');
  }
  await bridge.close();
  config = store.update({ appId: 'native-role-switch', nativeConversations: true, sandbox: 'workspace-write' });
  bridge = create();
  await bridge.start();
  const fresh = await send('new restricted native group');
  assert.ok(fresh.native && fresh.threadId && !fresh.lastError, fresh.lastError);
  const shellExposed = () => requests.at(-1).tools.some(tool => ['shell', 'exec_command'].includes(tool.name));
  assert.equal(shellExposed(), false);
  for (const mode of ['allowlist', 'owner', 'open', 'owner']) {
    bridge.applyThreadSettings(store.update({ access: { permissionMode: mode, permissionGroups: ['test'] } }));
    const next = await send('check native permissions ' + mode);
    assert.equal(next.lastError, undefined);
    assert.equal(next.threadId, fresh.threadId);
    assert.equal(next.permissions.sandbox, mode === 'owner' ? 'read-only' : 'workspace-write');
    assert.equal(shellExposed(), mode !== 'owner', 'native shell exposure for ' + mode);
  }
  console.log('Native migration, project, isolation, restart, tool catalog, writer handoff and rollback passed.');
} finally {
  await desktop?.close();
  await bridge?.close();
  model.closeAllConnections();
  model.close();
  assert.equal(dirname(resolve(home)), resolve(tmpdir()));
  assert.ok(basename(home).startsWith('qqbot-native-test-'));
  await rm(home, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 });
}
