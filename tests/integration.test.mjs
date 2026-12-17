import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:http';
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import { randomBytes } from 'node:crypto';
import { MockAgent } from 'undici';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import WebSocket, { WebSocketServer } from 'ws';
import { liveFixture } from './fixtures/live-server.mjs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ConfigStore, SessionStore, ConversationStorage, syncDesktopSidebar, CodexClient, QQBridge, QQTransport, BotController, InteractionBroker, MediaStore, configSchema, callService, describeImage, dynamicTools, DesktopTasks,
  ReplyLimiter, replyPolicy, cacheMsgId, getCachedReplyIds, resolveReplyTarget, serviceAddress, BrowserAccess, downloadFile, GptLive, openResponsesTransport, reduceHistoryMedia } from '../dist/index.js';

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const fixture = resolve('tests/fixtures/codex-server.mjs');
const temp = () => mkdtemp(join(tmpdir(), 'codex-qqbot-test-'));
process.env.CODEX_HOME = await temp();
delete process.env.CODEX_SQLITE_HOME;
process.env.QQBOT_DATA_DIR = await temp();
const requireTrace = (directory) => readFileSync(join(directory, 'protocol.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
const waitFor = async (predicate) => {
  const deadline = Date.now() + 10000;
  while (!predicate()) { if (Date.now() > deadline) throw new Error('Timed out waiting for fixture state'); await new Promise((resolve) => setTimeout(resolve, 10)); }
};
const message = (text, scope = 'c2c', id = 'alice', senderId = 'alice') => ({ target: { scope, targetId: id, msgId: 'msg-' + Math.random(), ...(scope === 'group' ? { replyUserId: senderId } : {}) }, text, senderId, shouldAnswer: true, attachments: [] });
const currentText = turn => turn.params.input.find(input => input.type === 'text' && !['[QQ Bot 本轮文件目录]\n', '[QQ Bot 群聊上下文：', '[QQ Bot 引用上下文：'].some(prefix => input.text.startsWith(prefix)))?.text || '';
const groupContext = (turn) => JSON.parse(turn.params.input.find(input => input.type === 'text' && input.text.startsWith('[QQ Bot 群聊上下文：')).text.split('\n').slice(1).join('\n'));
const referenceContext = turn => JSON.parse(turn.params.input.find(input => input.type === 'text' && input.text.startsWith('[QQ Bot 引用上下文：')).text.split('\n').slice(1).join('\n')).reference;
class FakeQQ {
  messages = []; files = []; streams = []; failedSends = 0; failNextMarkdown = false; failNextFile = false; fileDelayMs = 0;
  async connect(onMessage, onInteraction) { this.onMessage = onMessage; this.onInteraction = onInteraction; }
  close() { this.closed = true; }
  async sendMarkdown(target, text, opts) { if (this.failNextMarkdown) { this.failNextMarkdown = false; this.failedSends++; throw new Error('fixture QQ delivery unavailable'); } const receipt = { id: 'sent-' + this.messages.length, ext_info: { ref_idx: 'sent-ref-' + this.messages.length } }; this.messages.push({ target, text, opts, receipt }); return receipt; }
  async sendFile(target, path, fileName, sendAs = 'auto') { if (this.failNextFile) { this.failNextFile = false; throw new Error('fixture file delivery unavailable'); } if (this.fileDelayMs) await new Promise(resolve => setTimeout(resolve, this.fileDelayMs)); const receipt = { id: 'file-' + this.files.length, ext_info: { ref_idx: 'file-ref-' + this.files.length } }; this.files.push({ target, path, fileName, sendAs, receipt }); return { upload: { file_info: 'fixture-media' }, message: receipt }; }
  openStream(target) { const receipt = { id: 'stream-' + this.streams.length, ext_info: { ref_idx: 'stream-ref-' + this.streams.length } }; const stream = { target, receipt, updates: [], completeCount: 0, async update(text) { this.updates.push(text); }, async complete() { this.completeCount++; return receipt; } }; this.streams.push(stream); return stream; }
}

test('GPT-Live finalizes WAV clips, keeps tail audio, isolates jobs and handles cancellation, failure and delivery retry', { timeout: 15000 }, async () => {
  const directory = await temp(), peer = await liveFixture();
  const config = configSchema.parse({ live: { enabled: true, apiKey: 'fixture-api-secret', silenceMs: 1000, maxDurationSeconds: 5 } }).live;
  let voiceRequest;
  const live = new GptLive(() => config, { socket: (url, key) => peer.socket(url, key), fetch: async (url, options) => {
    voiceRequest = { url, body: JSON.parse(options.body), authorization: options.headers.Authorization };
    return new Response(JSON.stringify({ id: 'voice_fixture', name: '新音色' }), { status: 200 });
  } });
  try {
    const initial = live.start('bot:c2c:alice', directory, { text: '你好，语音接口已接入。', voice_id: 'voice_fixture' });
    assert.throws(() => live.get('bot:group:team', initial.id), /其他会话/);
    const job = await live.wait('bot:c2c:alice', initial.id);
    assert.equal(job.status, 'completed'); assert.equal(job.result.finalized, true);
    assert.equal(job.result.transcript, '你好，语音接口已接入。'); assert.equal(job.result.stopReason, 'silence');
    assert.equal(job.result.usage.seconds, 1.1);
    const bytes = await readFile(job.result.path);
    assert.equal(bytes.toString('ascii', 0, 4), 'RIFF'); assert.equal(bytes.readUInt32LE(24), 24000);
    assert.equal(bytes.readUInt32LE(40), bytes.length - 44);
    assert.equal(bytes.readInt16LE(bytes.length - 2), 4000, 'audio arriving after close request but before final event is retained');
    assert.ok(!JSON.stringify(job).includes('fixture-api-secret'));
    const record = peer.requests[0];
    assert.equal(record.authorization, 'Bearer fixture-api-secret');
    assert.equal(record.events[0].type, 'session.start');
    assert.equal(record.events[0].session.store, false);
    assert.deepEqual(record.events[0].session.audio.output.voice, { id: 'voice_fixture' });
    assert.ok(record.events.some(event => event.type === 'session.close'));
    let attempts = 0;
    const failed = await live.deliver(job.owner, job.id, async () => { attempts++; throw new Error('fixture QQ unavailable'); });
    assert.equal(failed.delivery, 'failed'); assert.equal(failed.status, 'completed');
    live.cancel(job.owner, job.id);
    await Promise.all([live.deliver(job.owner, job.id, async () => { attempts++; }), live.deliver(job.owner, job.id, async () => { attempts++; })]);
    await live.deliver(job.owner, job.id, async () => { attempts++; });
    assert.equal(attempts, 2, 'failed delivery retries once; concurrent and repeated success calls do not duplicate');
    assert.equal(peer.requests.length, 1, 'retry never regenerates speech');
    const voice = await live.createVoice({ name: '新音色', prompt: '成年女性声音，清晰温柔。' });
    assert.equal(voice.id, 'voice_fixture'); assert.equal(voiceRequest.url, 'https://api.openai.com/v1/audio/voices');
    assert.deepEqual(voiceRequest.body, { type: 'prompt', name: '新音色', prompt: '成年女性声音，清晰温柔。' });
    peer.setMode('hold');
    const running = live.start('bot:c2c:alice', directory, { text: '等待取消' });
    assert.throws(() => live.start('bot:c2c:alice', directory, { text: '重复请求' }), /已有语音/);
    await waitFor(() => live.get(running.owner, running.id).status === 'generating');
    live.cancel(running.owner, running.id);
    assert.equal((await live.wait(running.owner, running.id)).status, 'cancelled');
    peer.setMode('error');
    const errorJob = live.start('bot:c2c:alice', directory, { text: '测试拒绝' });
    const rejected = await live.wait(errorJob.owner, errorJob.id);
    assert.equal(rejected.status, 'failed'); assert.ok(!rejected.error.includes('fixture-api-secret'));
    peer.setMode('filtered');
    const filtered = live.start('bot:c2c:alice', directory, { text: '提前结束测试' });
    assert.match((await live.wait(filtered.owner, filtered.id)).error, /提前结束/);
    peer.setMode('disconnect');
    const lost = live.start('bot:c2c:alice', directory, { text: '断线测试' });
    assert.match((await live.wait(lost.owner, lost.id)).error, /session.closed/);
    peer.setMode('hold');
    const timed = live.start('bot:c2c:alice', directory, { text: '超时测试' });
    assert.match((await live.wait(timed.owner, timed.id)).error, /时长上限/);
    assert.deepEqual((await readdir(directory)).filter(name => name.endsWith('.wav')), [job.result.path.split(/[\\/]/).at(-1)], 'incomplete jobs leave no audio files');
    config.enabled = false;
    assert.throws(() => live.start('owner', directory, { text: '禁用' }), /尚未启用/);
  } finally { await live.close(); await peer.close(); }
});

test('TTS providers use isolated credentials and finalize complete WAVs', { timeout: 10000 }, async () => {
  const directory = await temp();
  const store = new ConfigStore(directory);
  const config = store.update({ live: {
    enabled: true, provider: 'dashscope', apiKey: 'fixture-openai',
    dashscope: { apiKey: 'fixture-dashscope', region: 'international', workspaceId: 'llm-test' },
    minimax: { apiKey: 'fixture-minimax' }, mimo: { apiKey: 'fixture-mimo', instructions: '语气轻松' },
  } }).live;
  store.update({ live: { minimax: { voice: 'female-tianmei' } } });
  assert.equal(store.read().live.minimax.apiKey, 'fixture-minimax');
  const publicConfig = store.publicConfig().live;
  assert.ok(['dashscope', 'minimax', 'mimo'].every(provider => publicConfig[provider].keyConfigured));
  assert.doesNotMatch(JSON.stringify(publicConfig), /fixture-|apiKey/);

  const pcm = Buffer.from([0x34, 0x12, 0x78, 0x56]);
  const commands = [], requests = [];
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise((resolve, reject) => server.once('listening', resolve).once('error', reject));
  server.on('connection', (ws, request) => {
    ws.on('message', raw => {
      const command = JSON.parse(raw);
      const { action, task_id } = command.header;
      commands.push({ command, authorization: request.headers.authorization });
      const event = name => ws.send(JSON.stringify({ header: { task_id, event: name } }));
      if (action === 'run-task') event('task-started');
      if (action === 'finish-task') { ws.send(pcm.subarray(0, 2)); ws.send(pcm.subarray(2)); event('task-finished'); }
    });
  });
  const live = new GptLive(() => config, {
    socket(url, key) {
      assert.equal(url, 'wss://llm-test.ap-southeast-1.maas.aliyuncs.com/api-ws/v1/inference');
      return new WebSocket(`ws://127.0.0.1:${server.address().port}`, { headers: { Authorization: `Bearer ${key}` } });
    },
    async fetch(url, options) {
      const body = JSON.parse(options.body);
      requests.push({ url, headers: options.headers, body });
      const lines = url.includes('minimaxi.com')
        ? [{ trace_id: 'minimax-id', data: { status: 1, audio: pcm.toString('hex') } }, { data: { status: 2 }, base_resp: { status_code: 0 } }]
        : [{ id: 'mimo-id', choices: [{ delta: { audio: { data: pcm.toString('base64') } } }] },
          ...(body.messages.at(-1).content === '断开' ? [] : [{ choices: [{ finish_reason: 'stop' }] }, '[DONE]'])];
      if (body.messages?.at(-1).content === '取消') {
        return new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true }));
      }
      const bytes = Buffer.from(lines.map(line => `data: ${line === '[DONE]' ? line : JSON.stringify(line)}\r\n\r\n`).join(''));
      return new Response(new ReadableStream({ start(stream) {
        stream.enqueue(bytes.subarray(0, 9)); stream.enqueue(bytes.subarray(9)); stream.close();
      } }), { headers: { 'Content-Type': 'text/event-stream' } });
    },
  });
  try {
    for (const provider of ['dashscope', 'minimax', 'mimo']) {
      config.provider = provider;
      const job = live.start('speech-test', directory, { text: '原文。', voice_id: provider === 'mimo' ? '茉莉' : 'voice-fixture' });
      const result = await live.wait(job.owner, job.id);
      assert.equal(result.status, 'completed', result.error);
      assert.equal(result.provider, provider);
      assert.equal(result.result.transcript, '');
      const wav = await readFile(result.result.path);
      assert.equal(wav.readUInt32LE(24), 24000);
      assert.deepEqual(wav.subarray(44), pcm);
    }
    assert.deepEqual(commands.map(item => item.command.header.action), ['run-task', 'continue-task', 'finish-task']);
    assert.ok(commands.every(item => item.command.header.task_id === commands[0].command.header.task_id && item.authorization === 'Bearer fixture-dashscope'));
    assert.equal(commands[0].command.payload.parameters.voice, 'voice-fixture');
    assert.equal(commands[1].command.payload.input.text, '原文。');
    assert.equal(requests[0].headers.Authorization, 'Bearer fixture-minimax');
    assert.equal(requests[0].body.text, '原文。');
    assert.equal(requests[0].body.voice_setting.voice_id, 'voice-fixture');
    assert.equal(requests[1].headers['api-key'], 'fixture-mimo');
    assert.equal(requests[1].body.audio.voice, '茉莉');
    assert.deepEqual(requests[1].body.messages, [{ role: 'user', content: '语气轻松' }, { role: 'assistant', content: '原文。' }]);
    const truncated = live.start('speech-test', directory, { text: '断开' });
    assert.match((await live.wait(truncated.owner, truncated.id)).error, /未收到供应商的完成信号/);
    const cancelled = live.start('speech-test', directory, { text: '取消' });
    live.cancel(cancelled.owner, cancelled.id);
    assert.equal((await live.wait(cancelled.owner, cancelled.id)).status, 'cancelled');
    assert.equal((await readdir(directory)).filter(file => file.endsWith('.wav')).length, 3);
  } finally {
    await live.close();
    for (const socket of server.clients) socket.terminate();
    await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
});

test('GPT-SoVITS selects the installed local voice and uses the normal preview and delivery job', async () => {
  const directory = await temp();
  const previous = process.env.QQBOT_SOVITS_ROOT;
  const store = new ConfigStore(directory);
  const live = new GptLive(() => store.read().live);
  try {
    delete process.env.QQBOT_SOVITS_ROOT;
    assert.equal(store.publicConfig().live.sovits.directory, '');
    assert.equal(store.publicConfig().live.sovits.available, false);
    process.env.QQBOT_SOVITS_ROOT = directory;
    store.update({ live: { enabled: true, provider: 'sovits', maxDurationSeconds: 5, sovits: { temperature: 0.8, idleMinutes: 4 } } });
    store.update({ live: { sovits: { topK: 15, topP: 0.85, speedFactor: 1.2, maxChars: 65 } } });
    assert.throws(() => live.start('local', directory, { text: '你好。' }), /安装未就绪/);
    const runtime = join(directory, 'runtime');
    const pack = join(runtime, 'voices', 'firefly');
    const entry = join(directory, 'packages', 'sovits-runtime', 'src');
    await Promise.all([mkdir(pack, { recursive: true }), mkdir(entry, { recursive: true }), mkdir(join(runtime, 'venv', 'Scripts'), { recursive: true })]);
    await Promise.all([
      writeFile(join(pack, 'voice.json'), JSON.stringify({ name: '本地测试音色' })),
      writeFile(join(runtime, 'venv', 'Scripts', 'python.exe'), ''),
      writeFile(join(directory, 'package.json'), '{"type":"module"}'),
      writeFile(join(entry, 'index.js'), `
        export function createRuntime(options) {
          if (!options.installDir.endsWith('runtime')) throw new Error('wrong installation');
          if (options.idleUnloadMs !== 240000) throw new Error('wrong startup idle setting');
          const engine = { idleUnloadMs: options.idleUnloadMs, touched: false, touch() { this.touched = true; } };
          return { engine, async renderPreview(text, { signal, onReady, maxDurationMs, maxChars, params, allowExcerpt }) {
            onReady();
            if (maxDurationMs !== 5000) throw new Error('wrong audio limit');
            if (maxChars !== 65 || params.temperature !== 0.8 || params.topK !== 15 || params.topP !== 0.85 || params.speedFactor !== 1.2) {
              throw new Error('local synthesis settings did not reach the engine');
            }
            signal.throwIfAborted();
            if (text === '超限') {
              if (engine.idleUnloadMs !== 0 || !engine.touched) throw new Error('idle timer was not cancelled');
              if (!allowExcerpt) throw Object.assign(new Error('limit'), { code: 'audio-too-long' });
            }
            const wav = Buffer.alloc(44 + 9600);
            wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
            wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
            wav.writeUInt32LE(48000, 24); wav.writeUInt32LE(96000, 28); wav.writeUInt16LE(2, 32);
            wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(9600, 40);
            return { wav, durationMs: 100 };
          }, async stop() {} };
        }
      `),
    ]);
    assert.deepEqual(store.publicConfig().live.sovits, {
      directory, available: true, voice: '本地测试音色', temperature: 0.8, topK: 15, topP: 0.85, speedFactor: 1.2,
      maxChars: 65, idleMinutes: 4, autoSpeak: false,
    });
    assert.throws(() => live.start('local', directory, { text: '你好。', voice_id: 'cloud-voice' }), /音色包/);
    const job = live.start('local', directory, { text: '你好。' });
    const complete = await live.wait(job.owner, job.id);
    assert.equal(complete.status, 'completed', complete.error);
    assert.equal(complete.provider, 'sovits');
    assert.equal(complete.result.durationSeconds, 0.1);
    const wav = await readFile(complete.result.path);
    assert.equal(wav.readUInt32LE(24), 48000);
    assert.equal(wav.readUInt32LE(40), 9600);
    const sent = await live.deliver(job.owner, job.id, result => assert.deepEqual(readFileSync(result.path), wav), 'voice');
    assert.equal(sent.delivery, 'sent');
    store.update({ live: { sovits: { idleMinutes: 0 } } });
    live.setLocalIdleMinutes(0);
    const over = live.start('local', directory, { text: '超限' });
    assert.match((await live.wait(over.owner, over.id)).error, /时长上限/);
    assert.equal((await readdir(directory)).filter(file => file.endsWith('.wav')).length, 1);
    const excerpt = live.start('local', directory, { text: '超限' }, undefined, true);
    assert.equal((await live.wait(excerpt.owner, excerpt.id)).status, 'completed', 'automatic narration can request a bounded excerpt');
  } finally {
    await live.close();
    if (previous === undefined) delete process.env.QQBOT_SOVITS_ROOT; else process.env.QQBOT_SOVITS_ROOT = previous;
    await rm(directory, { recursive: true, force: true });
  }
});

test('GPT-Live uses the real QQ dynamic-tool round trip, archives per thread, sends once and honors network restrictions', { timeout: 15000 }, async () => {
  const directory = await temp(), peer = await liveFixture();
  const config = configSchema.parse({ appId: 'live-bot', cwd: directory, codexCommand: fixture, codexArgs: [directory],
    access: { c2cMode: 'open', groupMode: 'open' }, live: { enabled: true, apiKey: 'fixture-api-secret', silenceMs: 1000 } });
  const store = new ConfigStore(directory);
  store.update(config);
  const controller = new BotController(store, quiet);
  const live = new GptLive(() => config.live, { socket: (url, key) => peer.socket(url, key) });
  const qq = new FakeQQ(), client = new CodexClient(config, quiet);
  const localReads = [];
  let bridge;
  bridge = new QQBridge(config, directory, qq, client, quiet, undefined, undefined, async (target, params, signal, allowExcerpt) => {
    const session = bridge.status().sessions.find(item => item.scope === target.scope && item.peerId === target.targetId);
    const output = bridge.storage.audioDirectory(target, session.threadId);
    if (config.live.provider === 'sovits') {
      localReads.push({ text: params.text, precedingReply: qq.messages.at(-1)?.text, allowExcerpt: Boolean(allowExcerpt) });
      const path = join(output, `fixture-local-${localReads.length}.wav`);
      await writeFile(path, await readFile(qq.files[0].path));
      return { status: 'completed', result: { path } };
    }
    const job = live.start(`${target.scope}:${target.targetId}`, output, params, signal);
    return live.wait(job.owner, job.id);
  });
  try {
    await bridge.start();
    controller.bridge = bridge;
    await bridge.handleMessage(message('gpt-live-check voice', 'group', 'team', 'alice'));
    await waitFor(() => requireTrace(directory).some(item => item.liveAudio));
    await waitFor(() => bridge.status().sessions.every(item => !item.busy && !item.queued));
    const sent = requireTrace(directory).find(item => item.liveAudio).liveAudio;
    assert.equal(sent.success, true);
    const metadata = JSON.parse(sent.contentItems[0].text);
    assert.equal(metadata.sent, true); assert.equal(metadata.send_as, 'voice');
    assert.equal(qq.files.length, 1, 'the final file link does not resend an already delivered clip');
    assert.equal(qq.files[0].sendAs, 'voice');
    assert.ok(qq.files[0].path.startsWith(bridge.storage.paths({ scope: 'group', targetId: 'team' }).directory));
    const firstHistory = await controller.conversation('group', 'team');
    const firstReply = firstHistory.messages.find(item => item.role === 'assistant');
    assert.ok(firstReply?.text);
    assert.deepEqual(firstReply.files?.map(file => file.path), [await realpath(qq.files[0].path)], 'the sent clip is attached to its reply');
    assert.match(qq.files[0].path, /audio[\\/]gpt-live-/);
    const start = requireTrace(directory).find(item => item.method === 'thread/start');
    assert.ok(start.params.dynamicTools.some(tool => tool.name === 'qqbot_live'));
    const session = bridge.status().sessions[0];
    await bridge.manageSession('group', 'team', 'configure', { networkAccess: 'disabled', sandbox: 'workspace-write' });
    await bridge.handleMessage(message('gpt-live-check file', 'group', 'team', 'alice'));
    await waitFor(() => requireTrace(directory).filter(item => item.liveAudio).length === 2);
    await waitFor(() => bridge.status().sessions.every(item => !item.busy && !item.queued));
    const denied = requireTrace(directory).filter(item => item.liveAudio).at(-1).liveAudio;
    assert.equal(denied.success, false); assert.match(denied.contentItems[0].text, /禁止联网/);
    assert.equal(peer.requests.length, 1); assert.equal(qq.files.length, 1);
    assert.equal(bridge.status().sessions[0].threadId, session.threadId);

    config.live.provider = 'sovits';
    const idle = () => waitFor(() => bridge.status().sessions.every(item => !item.busy && !item.queued));
    await bridge.handleMessage(message('默认仅回复文字', 'group', 'team', 'alice'));
    await idle();
    assert.equal(localReads.length, 0);
    config.live.sovits.autoSpeak = true;
    await bridge.handleMessage(message('auto-speak-check 最终回复', 'group', 'team', 'alice'));
    await idle();
    assert.deepEqual(localReads.map(entry => entry.text), ['这是最终回复。']);
    assert.ok(localReads[0].precedingReply.includes('这是最终回复。'), 'text is already delivered before synthesis');
    assert.equal(qq.files.length, 2, 'duplicate turn completion does not resend voice');
    assert.equal(qq.files.at(-1).sendAs, 'voice');
    await bridge.handleMessage(message('gpt-live-check file audio-only', 'group', 'team', 'alice'));
    await idle();
    assert.equal(localReads.length, 2, 'only the explicit local audio request ran this turn');
    assert.deepEqual(localReads.map(entry => entry.allowExcerpt), [true, false]);
    assert.equal(qq.files.length, 3);
    assert.equal(qq.files.at(-1).sendAs, 'file');
    const history = await controller.conversation('group', 'team');
    const reply = history.messages.at(-1);
    assert.equal(reply.role, 'assistant');
    assert.equal(reply.text, '');
    assert.deepEqual(reply.files.map(({ path, image }) => ({ path, image })), [
      { path: await realpath(qq.files.at(-1).path), image: false },
    ], 'a clip-only reply has its own file card');
  } finally { await bridge.close(); await live.close(); await peer.close(); }
});

test('Session persistence merges independent writers without losing other conversations and refuses corrupt history maps', async () => {
  const directory = await temp(), first = new SessionStore(directory), second = new SessionStore(directory);
  const alice = { threadId: 'alice-thread', name: '原私聊', prompt: '独立角色', sandbox: 'read-only' };
  const group = { threadId: 'group-thread', name: '原群聊', model: 'group-model', previousThreadId: 'old-group-thread' };
  first.set('app:c2c:alice', alice);
  second.set('app:group:team', group);
  first.set('app:c2c:alice', { ...alice, name: '已重命名' });
  const restored = new SessionStore(directory);
  assert.deepEqual(restored.get('app:group:team'), group, 'a stale writer preserves another peer saved since it was opened');
  assert.deepEqual(restored.get('app:c2c:alice'), { ...alice, name: '已重命名' });
  const healthy = await readFile(join(directory, 'sessions.json'), 'utf8');
  await writeFile(join(directory, 'sessions.json'), '{"truncated":');
  await assert.rejects(async () => first.set('app:c2c:alice', { ...alice, name: 'must not overwrite' }), SyntaxError);
  assert.equal(await readFile(join(directory, 'sessions.json'), 'utf8'), '{"truncated":');
  await writeFile(join(directory, 'sessions.json'), healthy);
  second.set('other-bot:c2c:bob', { threadId: 'another-bot-thread', contextWindow: 128000 });
  const all = JSON.parse(await readFile(join(directory, 'sessions.json'), 'utf8'));
  assert.equal(Object.keys(all).length, 3); assert.equal(all['app:c2c:alice'].threadId, 'alice-thread');
  assert.ok((await readdir(directory)).every(path => !path.endsWith('.tmp')), 'successful saves leave no temporary files');
});

test('Binding QR failures retain manual and link fallback and stale rendering cannot replace a refreshed code', async () => {
  const { transform } = await import('esbuild');
  const { code } = await transform(await readFile('src/ui/binding-qr.ts', 'utf8'), { loader: 'ts', format: 'esm' });
  const { renderBindingQr } = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));
  const image = { dataset: {}, style: {}, src: '', removeAttribute(name) { if (name === 'src') this.src = ''; } }, link = {}, status = {};
  await renderBindingQr(image, link, status, 'https://q.qq.com/first', async () => { throw new Error('qrcode interop unavailable'); });
  assert.equal(image.style.display, 'none'); assert.equal(link.href, 'https://q.qq.com/first'); assert.equal(link.hidden, false);
  assert.equal(status.hidden, false); assert.match(status.textContent, /手动绑定/);
  let release;
  const old = renderBindingQr(image, link, status, 'https://q.qq.com/old', () => new Promise(resolve => { release = resolve; }));
  await renderBindingQr(image, link, status, 'https://q.qq.com/new', async () => ({ dataUrl: 'data:image/png;base64,new' }));
  release({ dataUrl: 'data:image/png;base64,old' }); await old;
  assert.equal(image.src, 'data:image/png;base64,new'); assert.equal(link.href, 'https://q.qq.com/new'); assert.equal(status.hidden, true);
  image.onerror(); assert.equal(image.style.display, 'none'); assert.equal(status.hidden, false); assert.equal(link.hidden, false);
  await renderBindingQr(image, link, status, '', async () => { throw new Error('no code should be requested'); });
  assert.equal(image.src, ''); assert.equal(image.style.display, 'none'); assert.equal(status.hidden, true); assert.equal(link.hidden, true);
});

test('Persisted QQ tools refresh complete indexes without replacing history or unrelated tools', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const directory = await temp(); const sessions = join(directory, 'sessions'); await mkdir(sessions);
  const threadId = '11111111-2222-4333-8444-555555555555', path = join(sessions, 'legacy.jsonl');
  const previous = structuredClone(dynamicTools[0]); previous.description = 'Legacy file sender'; delete previous.inputSchema.properties.send_as;
  const unrelated = { type: 'function', name: 'unrelated_tool', description: 'Preserved', inputSchema: { type: 'object' } };
  const history = Buffer.from(JSON.stringify({ ordinal: 1, type: 'response_item', payload: { text: '保留群聊上下文和文件路径 %20.png' } }) + '\n');
  const checkpoint = { ordinal: 2, type: 'compacted', payload: { message: 'Preserved summary', resume_metadata: {
    dynamic_tools: { thread_id: threadId, tools: [previous, ...dynamicTools.slice(1), unrelated] } } } };
  const original = Buffer.concat([Buffer.from(JSON.stringify({ ordinal: 0, type: 'session_meta', payload: { id: threadId, history_mode: 'paginated', dynamic_tools: [...dynamicTools, unrelated] } }) + '\n'), history, Buffer.from(JSON.stringify(checkpoint) + '\n')]);
  await writeFile(path, original);
  const state = new DatabaseSync(join(directory, 'state_5.sqlite'));
  state.exec('PRAGMA foreign_keys = ON; CREATE TABLE threads (id TEXT PRIMARY KEY); CREATE TABLE thread_dynamic_tools (thread_id TEXT REFERENCES threads(id), position INTEGER, name TEXT, description TEXT, input_schema TEXT, PRIMARY KEY(thread_id,position))');
  state.prepare('INSERT INTO threads VALUES (?)').run(threadId);
  const insert = state.prepare('INSERT INTO thread_dynamic_tools VALUES (?, ?, ?, ?, ?)');
  for (const [position, tool] of dynamicTools.entries()) insert.run(threadId, position, tool.name, tool.description, JSON.stringify(tool.inputSchema));
  insert.run(threadId, dynamicTools.length, unrelated.name, unrelated.description, JSON.stringify(unrelated.inputSchema));
  const client = new CodexClient(configSchema.parse({ cwd: directory }), quiet); client.runtimeHome = directory;
  let loaded = false;
  client.call = async method => method === 'thread/read' ? { thread: { id: threadId, path } } : { data: loaded ? [threadId] : [] };
  try {
    assert.equal(await client.refreshThreadTools(threadId, dynamicTools), true);
    const updated = await readFile(path);
    assert.ok(updated.subarray(0, original.length).equals(original), 'chat records, compaction state and their byte offsets are preserved');
    const event = JSON.parse(updated.subarray(original.length).toString());
    assert.equal(event.ordinal, 3);
    assert.equal(event.type, 'dynamic_tools_updated');
    assert.equal(event.payload.thread_id, threadId);
    assert.deepEqual(event.payload.tools, [...dynamicTools, unrelated]);
    assert.deepEqual(JSON.parse(state.prepare('SELECT input_schema FROM thread_dynamic_tools WHERE name=?').get(previous.name).input_schema).properties.send_as.enum, ['auto', 'image', 'file', 'voice']);
    assert.deepEqual(state.prepare('SELECT description FROM thread_dynamic_tools WHERE name=?').get(unrelated.name).description, unrelated.description);
    for (const tool of dynamicTools) {
      const row = state.prepare('SELECT description,input_schema FROM thread_dynamic_tools WHERE name=?').get(tool.name);
      assert.equal(row.description, tool.description);
      assert.deepEqual(JSON.parse(row.input_schema), tool.inputSchema);
    }
    state.prepare('DELETE FROM thread_dynamic_tools WHERE name=?').run(dynamicTools[1].name);
    loaded = true;
    assert.equal(await client.refreshThreadTools(threadId, dynamicTools), true, 'a current loaded catalog permits index-only repair without interrupting the thread');
    assert.ok((await readFile(path)).equals(updated), 'index-only repair leaves the entire rollout untouched');
    assert.ok(state.prepare('SELECT name FROM thread_dynamic_tools WHERE name=?').get(dynamicTools[1].name));
    for (const tool of dynamicTools) state.prepare('DELETE FROM thread_dynamic_tools WHERE name=?').run(tool.name);
    assert.equal(await client.refreshThreadTools(threadId, dynamicTools), true, 'fresh native threads receive every missing tool index');
    assert.ok((await readFile(path)).equals(updated), 'initial index population never rewrites the loaded conversation');
    assert.equal(state.prepare('SELECT COUNT(*) AS n FROM thread_dynamic_tools WHERE thread_id=?').get(threadId).n, dynamicTools.length + 1);
    loaded = true;
    assert.equal(await client.refreshThreadTools(threadId, dynamicTools), false, 'current schemas do not reload an active cache');
    await assert.rejects(client.refreshThreadTools(threadId, [{ ...dynamicTools[0], description: 'A later revision' }, ...dynamicTools.slice(1)]), /重启/);
    assert.ok((await readFile(path)).equals(updated), 'loaded threads are never rewritten');
    const { zstdCompressSync, zstdDecompressSync } = await import('node:zlib');
    if (zstdCompressSync) {
      const timestamp = '2026-10-31T06:29:46.000Z';
      const tokenCount = JSON.stringify({ ordinal: 3, timestamp, type: 'event_msg', payload: { type: 'token_count',
        info: { last_token_usage: { total_tokens: 120 }, model_context_window: 16000 } } });
      const archivedHistory = Buffer.concat([original, Buffer.from(tokenCount)]);
      const compressedPath = path + '.zst', archive = zstdCompressSync(archivedHistory);
      await writeFile(compressedPath, archive);
      await rm(path);
      loaded = false;
      assert.equal(await client.refreshThreadTools(threadId, dynamicTools), true, 'the logical JSONL path also works for a compressed session with a stale checkpoint');
      const compressed = await readFile(compressedPath);
      const decoded = zstdDecompressSync(compressed);
      assert.deepEqual(decoded.subarray(0, archivedHistory.length), archivedHistory);
      const archivedUpdate = JSON.parse(decoded.subarray(archivedHistory.length).toString());
      assert.equal(archivedUpdate.ordinal, 4);
      assert.deepEqual(archivedUpdate.payload, event.payload);
      assert.deepEqual(await client.readContextUsage(threadId), { threadId, usedTokens: 120, windowTokens: 16000, updatedAt: Date.parse(timestamp) });
      assert.equal(await client.refreshThreadTools(threadId, dynamicTools), false, 'a second scan reads the updated catalog');
      assert.deepEqual(await readFile(compressedPath), compressed, 'a current archive remains untouched');
      await assert.rejects(readFile(path), { code: 'ENOENT' }, 'QQ Bot leaves materialization to Codex');
    }
    const pendingId = '11111111-2222-4333-8444-666666666666', pendingPath = join(sessions, 'pending-rollout.jsonl');
    client.call = async method => method === 'thread/read' ? { thread: { id: pendingId, path: pendingPath } } : { data: [pendingId] };
    assert.equal(await client.refreshThreadTools(pendingId, dynamicTools, { created: true }), false, 'new-thread creation proceeds before the native parent row is persisted');
    assert.equal(state.prepare('SELECT COUNT(*) AS n FROM thread_dynamic_tools WHERE thread_id=?').get(pendingId).n, 0);
    state.prepare('INSERT INTO threads VALUES (?)').run(pendingId);
    assert.equal(await client.refreshThreadTools(pendingId, dynamicTools, { created: true }), true, 'new-thread indexes can be filled without waiting for the asynchronous rollout writer');
    assert.deepEqual(state.prepare('SELECT name FROM thread_dynamic_tools WHERE thread_id=? ORDER BY position').all(pendingId).map(row => row.name), dynamicTools.map(tool => tool.name));
    await assert.rejects(readFile(pendingPath), { code: 'ENOENT' }, 'index initialization neither reads nor creates the pending native rollout');
    await assert.rejects(client.refreshThreadTools(pendingId, dynamicTools), { code: 'ENOENT' }, 'missing established history is not silently ignored');
    const persisted = JSON.stringify({ ordinal: 0, type: 'session_meta', payload: { id: pendingId, dynamic_tools: dynamicTools } }) + '\n';
    await writeFile(pendingPath, persisted);
    assert.equal(await client.refreshThreadTools(pendingId, dynamicTools), false);
    assert.equal(await readFile(pendingPath, 'utf8'), persisted, 'later native persistence and cold-resume repair keep the same history');
  } finally { state.close(); }
});

test('Desktop dispatch preserves original threads, queues busy targets, scopes jobs and recovers delivery after restart', { timeout: 10000 }, async t => {
  const { desktopFixture } = await import('./fixtures/desktop-server.mjs');
  const directory = await temp(); const desktop = await desktopFixture(directory);
  const delivered = []; let failDelivery = false; let controller;
  let online = true;
  const notify = async (target, text) => { if (failDelivery) { failDelivery = false; throw new Error('fixture QQ offline'); } delivered.push({ target, text }); };
  let manager = new DesktopTasks(directory, quiet, notify, () => true, () => online, () => fixture);
  t.after(async () => { await controller?.dispose(); manager.close(); await desktop.close(); });
  manager.attach(desktop.pipePath, desktop.owner);
  const source = { scope: 'group', targetId: 'source-group', replyUserId: 'alice' };
  const listed = await manager.list(source);
  assert.equal(listed.threads.length, 2);
  assert.ok(!listed.threads.some(thread => thread.id === desktop.owner));
  const job = await manager.action(source, { action: 'dispatch', thread_id: 'desktop-alpha', prompt: '继续原项目，完成这次任务。' });
  assert.equal(job.status, 'submitted'); assert.equal(delivered.length, 0, 'a previous final answer is never relayed as a new result');
  const sent = () => desktop.calls.filter(call => call.params?.tool === 'send_message_to_thread');
  assert.equal(sent().length, 1);
  const origin = JSON.parse(await readFile(join(directory, 'desktop-origin.json'), 'utf8'));
  assert.notEqual(origin.threadId, desktop.owner);
  assert.equal(sent()[0].params.threadId, origin.threadId);
  assert.equal(sent()[0].params.turnId, origin.turnId);
  await assert.rejects(manager.dispatch(source, origin.threadId, 'do not dispatch to controller'), /控制会话/);
  assert.ok(!(await manager.list(source)).threads.some(thread => thread.id === origin.threadId));
  assert.deepEqual(Object.keys(sent()[0].params.arguments).sort(), ['hostId', 'prompt', 'threadId'], 'dispatch never overrides the target model, permissions or context');
  assert.match(sent()[0].params.arguments.prompt, /继续原项目/);
  await manager.poll(); assert.equal(manager.listJobs(source)[0].status, 'running');
  desktop.threads.get('desktop-alpha').activeFlags = ['waitingOnApproval']; await manager.poll();
  assert.equal(manager.listJobs(source)[0].status, 'waiting');
  desktop.threads.get('desktop-alpha').activeFlags = [];
  await assert.rejects(manager.action(source, { action: 'cancel', job_id: job.id }), /已经交给/);
  online = false;
  desktop.finish('desktop-alpha', '这是本次任务的新结果。'); await manager.poll();
  assert.equal(manager.listJobs(source)[0].status, 'completed');
  assert.equal(delivered.length, 0, 'a completed job remains pending delivery while QQ is offline');
  online = true;
  await manager.poll();
  assert.equal(delivered.length, 1); assert.match(delivered[0].text, /本次任务的新结果/); assert.equal(delivered[0].target.replyUserId, 'alice');
  assert.equal(manager.listJobs({ scope: 'group', targetId: 'another-group' }).length, 0);
  await assert.rejects(manager.action({ scope: 'group', targetId: 'another-group' }, { action: 'retry_delivery', job_id: job.id }), /没有/);
  const cancelled = await manager.action(source, { action: 'dispatch', thread_id: 'desktop-beta', prompt: '等待后执行' });
  assert.equal(cancelled.status, 'queued'); assert.equal(sent().length, 1);
  await manager.action(source, { action: 'cancel', job_id: cancelled.id });
  const queued = await manager.action(source, { action: 'dispatch', thread_id: 'desktop-beta', prompt: '重启后台后继续等待' });
  manager.close(); manager = new DesktopTasks(directory, quiet, notify, () => true, () => true, () => fixture); manager.attach(desktop.pipePath, desktop.owner);
  await manager.poll(); assert.equal(manager.listJobs(source).find(item => item.id === queued.id).status, 'queued');
  desktop.finish('desktop-beta', '原任务结束'); await manager.poll(); assert.equal(sent().length, 2);
  const dispatchedTurn = desktop.threads.get('desktop-beta').turns[0].id;
  failDelivery = true; desktop.finish('desktop-beta', '恢复后的派发结果');
  desktop.threads.get('desktop-beta').turns.unshift({ id: 'later-unrelated-turn', status: 'completed', items: [{ type: 'agentMessage', id: 'later-answer', phase: 'final_answer', text: '另一轮结果，不能当作派发结果。' }] });
  await manager.poll();
  assert.equal(manager.listJobs(source).find(item => item.id === queued.id).turnId, dispatchedTurn, 'native summaries without user inputs identify the task acknowledgement, including tasks completed before polling');
  assert.match(manager.listJobs(source).find(item => item.id === queued.id).deliveryError, /fixture QQ offline/);
  await manager.action(source, { action: 'retry_delivery', job_id: queued.id });
  assert.equal(sent().length, 2, 'delivery retry never dispatches the task again');
  assert.equal(delivered.length, 2);
  assert.match(delivered[1].text, /恢复后的派发结果/);
  assert.doesNotMatch(delivered[1].text, /另一轮结果/);
  assert.doesNotMatch(delivered[1].text, /QQ Bot 任务 #/, 'internal task identifiers are removed from QQ results');
  const store = new ConfigStore(directory); store.update({ appId: 'desktop-fixture', cwd: directory });
  new SessionStore(directory).set('desktop-fixture:group:source-group', { threadId: 'qq-thread', prompt: 'QQ role remains local' });
  controller = new BotController(store, quiet);
  await controller.invoke('desktopAttach', { pipePath: desktop.pipePath, threadId: desktop.owner });
  const payload = { scope: 'group', target_id: 'source-group', action: 'desktop', operation: 'list' };
  await assert.rejects(controller.invoke('session', payload), /完全访问/);
  const createPayload = { ...payload, operation: 'create', project_id: 'empty', prompt: '检查' };
  await assert.rejects(controller.invoke('session', createPayload), /完全访问/);
  store.update({ sandbox: 'danger-full-access' });
  assert.equal((await controller.invoke('session', payload)).threads.length, 2);
  const desktopEnvironment = Object.fromEntries(['CODEX_APP_TOOLS_PIPE_PATH', 'CODEX_THREAD_ID', 'CODEX_SESSION_ID'].map(key => [key, process.env[key]]));
  try {
    for (const key of Object.keys(desktopEnvironment)) delete process.env[key];
    await controller.dispose(); controller = new BotController(store, quiet);
    assert.equal((await controller.invoke('session', payload)).threads.length, 2, 'desktop routing is restored after a clean daemon restart without another attach call');
  } finally { for (const [key, value] of Object.entries(desktopEnvironment)) if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  assert.equal((await controller.invoke('session', { ...payload, operation: 'projects' })).projects.length, 2);
  store.update({ desktopControl: false }); await assert.rejects(controller.invoke('session', payload), /已关闭/);
  await assert.rejects(controller.invoke('session', createPayload), /已关闭/);
  assert.ok(!desktop.calls.some(call => call.params?.tool === 'create_thread'));
  assert.ok(!desktop.calls.some(call => /thread\/start|thread\/resume|turn\/interrupt/.test(call.method)), 'only the desktop app controls its existing threads');
  assert.ok(!desktop.calls.some(call => call.params?.tool === 'wait_threads'), 'background monitoring works after the calling desktop turn has completed');
});

test('Desktop creation selects a local project, submits once and resumes tracking the correct QQ result', { timeout: 10000 }, async t => {
  const { desktopFixture } = await import('./fixtures/desktop-server.mjs');
  const directory = await temp(), options = {}, desktop = await desktopFixture(directory, options);
  const delivered = [], source = { scope: 'group', targetId: 'source-group', replyUserId: 'requester' };
  const start = () => {
    const manager = new DesktopTasks(directory, quiet, async (target, text) => delivered.push({ target, text }), () => true, () => true, () => fixture);
    manager.attach(desktop.pipePath, desktop.owner);
    return manager;
  };
  let manager = start();
  t.after(async () => { manager.close(); await desktop.close(); });
  const created = () => desktop.calls.filter(call => call.params?.tool === 'create_thread').map(call => call.params.arguments);
  const task = { action: 'create', project_id: 'empty', title: '  项目检查  ', prompt: '  检查当前项目  ' };
  const projects = (await manager.action(source, { action: 'projects' })).projects;
  assert.deepEqual(projects.map(p => p.projectId), ['local-alpha', 'empty']);
  assert.equal(projects[0].label, projects[1].label);
  assert.deepEqual((await manager.action(source, { action: 'projects', query: 'EMPTY' })).projects, [projects[1]]);
  for (const project_id of ['remote', 'cloud', directory, 'missing']) {
    await assert.rejects(manager.action(source, { ...task, project_id }), /本机项目/);
  }
  for (const invalid of [{ prompt: ' ' }, { prompt: 'a'.repeat(32001) }, { title: 'a'.repeat(121) }, { thread_id: 'desktop-alpha' }]) {
    await assert.rejects(manager.action(source, { ...task, ...invalid }), /首条任务|标题|本机项目/);
  }
  desktop.projects.shift();
  await assert.rejects(manager.action(source, { ...task, project_id: 'local-alpha' }), /不可用/);
  assert.equal(created().length, 0);
  assert.deepEqual(manager.listJobs(source), []);
  const job = await manager.action(source, task);
  assert.equal(job.status, 'submitted');
  assert.equal(job.cwd, projects[1].path);
  assert.equal(job.title, '项目检查');
  assert.equal(job.target, undefined);
  assert.ok(desktop.threads.has(job.threadId));
  const [request] = created();
  assert.deepEqual(request.target, { type: 'project', projectId: 'empty', environment: { type: 'local' } });
  assert.deepEqual(Object.keys(request).sort(), ['prompt', 'target', 'title']);
  assert.equal(request.title, job.title);
  assert.ok(request.prompt.startsWith('QQ Bot 任务 #' + job.id + '\n') && request.prompt.endsWith('\n检查当前项目'));
  manager.close(); manager = start();
  await manager.poll();
  assert.equal(manager.listJobs(source)[0].status, 'running');
  assert.deepEqual(manager.listJobs({ scope: 'group', targetId: 'someone-else' }), []);
  desktop.finish(job.threadId, '新会话已检查'); await manager.poll(); await manager.poll();
  assert.equal(created().length, 1);
  assert.deepEqual(delivered, [{ target: source, text: 'Codex 会话「项目检查」已完成\n\n新会话已检查' }]);
  const silent = await manager.action(source, { ...task, title: '', notify_qq: false });
  assert.equal(created()[1].title, undefined);
  assert.equal(silent.title, '新会话');
  desktop.finish(silent.threadId); await manager.poll();
  assert.equal(manager.listJobs(source)[0].status, 'completed');
  assert.equal(delivered.length, 1);
  options.unconfirmedCreation = true;
  const uncertain = await manager.action(source, { ...task, notify_qq: false });
  assert.equal(uncertain.status, 'unknown');
  assert.match(uncertain.error, /避免重复创建/);
  manager.close(); manager = start(); await manager.poll();
  assert.equal(manager.listJobs(source)[0].status, 'unknown');
  assert.equal(created().length, 3, 'missing receipts must never trigger another create');
  const origin = JSON.parse(await readFile(join(directory, 'desktop-origin.json'), 'utf8'));
  const init = requireTrace(join(directory, 'desktop-origin'));
  assert.equal(init.filter(m => m.method === 'thread/start').length, 1);
  assert.ok(!init.some(m => m.method === 'turn/start'), 'no extra model call');
  assert.ok(desktop.calls.filter(call => call.params?.tool === 'create_thread')
    .every(call => call.params.threadId === origin.threadId && call.params.turnId === 'origin-turn'));
  desktop.threads.get(origin.threadId).title = 'A different chat';
  await assert.rejects(manager.action(source, task), /无法核实/);
  assert.equal(created().length, 3, 'never fall back to the chat that loaded the plugin');
  assert.ok(!desktop.calls.some(call => call.params?.tool === 'send_message_to_thread'));
});

test('Desktop dispatch returns a completed task with a delegation receipt but no echoed task marker', async t => {
  const { desktopFixture } = await import('./fixtures/desktop-server.mjs');
  const directory = await temp(), desktop = await desktopFixture(directory, { acknowledge: false });
  const delivered = [];
  const manager = new DesktopTasks(directory, quiet, async (_target, text) => delivered.push(text), () => true, () => true, () => fixture);
  t.after(async () => { manager.close(); await desktop.close(); });
  manager.attach(desktop.pipePath, desktop.owner);
  const target = { scope: 'c2c', targetId: 'owner' };
  const job = await manager.action(target, { action: 'dispatch', thread_id: 'desktop-alpha', prompt: 'test' });
  const origin = JSON.parse(readFileSync(join(directory, 'desktop-origin.json'), 'utf8'));
  const actual = desktop.threads.get('desktop-alpha').turns[0];
  actual.status = 'completed';
  actual.items = [{ type: 'functionCallOutput', id: 'ack', namespace: 'codex_app', name: 'send_message_to_thread',
    output: { text: '<codex_delegation>\n<source_thread_id>' + origin.threadId + '</source_thread_id>\n<input>QQ Bot 任务 #' + job.id + '\nother text' } },
    { type: 'agentMessage', id: 'final', phase: 'final_answer', text: 'task done' }];
  await manager.poll(); await manager.poll();
  assert.equal(delivered.length, 1);
  assert.match(delivered[0], /task done/);
  await assert.rejects(manager.action(target, { action: 'retry_delivery', job_id: job.id }), /没有待重试/);
  assert.equal(delivered.length, 1);
});

test('Desktop dispatch identifies concurrent turns and fairly polls blocked targets', { timeout: 10000 }, async t => {
  const { desktopFixture } = await import('./fixtures/desktop-server.mjs');
  const options = { acknowledge: false, beforeDispatch(thread) {
    thread.turns.unshift({ id: 'human-' + thread.id, status: 'completed', items: [
      { type: 'agentMessage', phase: 'final_answer', text: 'Unrelated human result' },
    ] });
  } };
  const directory = await temp(), desktop = await desktopFixture(directory, options), delivered = [];
  const manager = new DesktopTasks(directory, quiet, async (_target, text) => delivered.push(text), () => true, () => true, () => fixture);
  t.after(async () => { manager.close(); await desktop.close(); });
  manager.attach(desktop.pipePath, desktop.owner);
  const source = { scope: 'group', targetId: 'source' };
  const racing = await manager.action(source, { action: 'dispatch', thread_id: 'desktop-alpha', prompt: 'Requested task' });
  await manager.poll();
  assert.equal(manager.listJobs(source)[0].turnId, undefined, 'a newer unrelated turn cannot establish ownership');
  assert.equal(manager.listJobs(source)[0].status, 'submitted');
  assert.equal(delivered.length, 0);
  const actual = desktop.threads.get('desktop-alpha').turns[0];
  actual.items.push({ type: 'agentMessage', phase: 'commentary', text: `QQ Bot 任务 #${racing.id}\nActual progress` });
  await manager.poll();
  assert.equal(manager.listJobs(source)[0].turnId, actual.id);
  desktop.finish('desktop-alpha', 'Requested result'); await manager.poll();
  assert.equal(delivered.length, 1); assert.match(delivered[0], /Requested result/);
  assert.doesNotMatch(delivered[0], /Unrelated|QQ Bot 任务 #/);
  options.beforeDispatch = undefined; options.acknowledge = true;
  for (let index = 0; index < 8; index++) await manager.action(source, { action: 'dispatch', thread_id: 'desktop-beta', prompt: 'Blocked ' + index, notify_qq: false });
  const free = await manager.action(source, { action: 'dispatch', thread_id: 'desktop-alpha', prompt: 'Independent work', notify_qq: false });
  assert.equal(free.status, 'submitted', 'eight jobs waiting on one target do not block a different target');
  desktop.finish('desktop-alpha'); await manager.poll();
  for (let index = 0; index < 8; index++) {
    const id = 'busy-' + index;
    desktop.threads.set(id, { id, kind: 'codex', title: id, cwd: directory, turns: [{ id: 'old-' + id, status: 'inProgress', items: [] }] });
    await manager.action(source, { action: 'dispatch', thread_id: id, prompt: 'Blocked unique target', notify_qq: false });
  }
  const last = await manager.action(source, { action: 'dispatch', thread_id: 'desktop-alpha', prompt: 'Round robin work', notify_qq: false });
  await manager.poll(); await manager.poll();
  assert.equal(manager.listJobs(source).find(job => job.id === last.id).status, 'running', 'targets beyond the first eight are polled on subsequent cycles');
});

test('Streaming delivery only confirms sent text and falls back when the final update or completion fails', async () => {
  const { transform } = await import('esbuild');
  const { code } = await transform(await readFile('src/transport/streaming-writer.ts', 'utf8'), { loader: 'ts', format: 'esm' });
  const { StreamingWriter } = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));
  for (const failure of ['none', 'update', 'complete', 'first']) {
    const confirmed = []; let visible = '', calls = 0, completions = 0;
    const writer = new StreamingWriter({ target: { scope: 'c2c', targetId: 'fixture' }, logger: quiet, throttleMs: 60000,
      bot: { openStream() { return {
        async update(text) { calls++; if (failure === 'first' || failure === 'update' && calls > 1) throw new Error('update failed'); visible = text; },
        async complete() { completions++; if (failure === 'complete') throw new Error('complete failed'); return 'receipt'; },
      }; } }, onComplete(_receipt, text) { confirmed.push(text); } });
    writer.append('first'); await writer.pushUpdate();
    writer.append(' + final'); await writer.finish(); await writer.finish();
    assert.equal(completions, 1, 'finish remains idempotent');
    assert.equal(writer.shouldFallback, failure !== 'none');
    assert.deepEqual(confirmed, failure === 'none' ? ['first + final'] : failure === 'update' ? ['first'] : []);
    assert.equal(visible, failure === 'update' ? 'first' : failure === 'first' ? '' : 'first + final');
  }
});

test('QQ replies render native file citations across streaming and static delivery, preserve Unicode and send only declared outputs', { timeout: 10000 }, async () => {
  const { transform } = await import('esbuild');
  const loadModule = async path => {
    const { code } = await transform(await readFile(path, 'utf8'), { loader: 'ts', format: 'esm' });
    return import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));
  };
  const { assistantText, fileCitations } = await loadModule('src/message-format.ts');
  const { chunkMarkdownText } = await loadModule('src/transport/chunker.ts');
  const citation = ':codex-file-citation{path="C:\\资料\\中文😀.pdf" purpose="source"}';
  assert.deepEqual(fileCitations(citation), [{ path: 'C:\\资料\\中文😀.pdf', purpose: 'source' }]);
  assert.equal(assistantText(citation, 'qq'), '（来源：中文😀.pdf）');
  assert.equal(assistantText(citation, 'ui'), '[来源：中文😀.pdf](<C:\\资料\\中文😀.pdf>)');
  assert.equal(fileCitations(':codex-file-citation{path="\\\\server\\共享\\原文.pdf" purpose="source"}')[0].path, '\\\\server\\共享\\原文.pdf');
  for (let end = 1; end < citation.length; end++) {
    assert.equal(assistantText(citation.slice(0, end), 'qq', true), '', 'an incomplete directive never leaks through a delta');
  }
  const code = '```text\n' + citation + '\n```\n`' + citation + '`';
  assert.equal(assistantText(code, 'qq'), code, 'code examples remain literal'); assert.deepEqual(fileCitations(code), []);
  assert.equal(assistantText('你好\uD83D', 'qq', true), '你好');
  assert.equal(assistantText('你好😀', 'qq', true), '你好😀');
  const long = '中'.repeat(99) + '😀'.repeat(200) + '尾';
  const chunks = chunkMarkdownText(long, 100);
  assert.equal(chunks.join(''), long); assert.ok(chunks.every(part => part.length <= 100 && part.isWellFormed()));

  const directory = await temp();
  const config = configSchema.parse({ appId: 'fixture-app', appSecret: 'fixture-secret', cwd: directory,
    codexCommand: fixture, codexArgs: [directory], access: { c2cMode: 'open', groupMode: 'open' } });
  const qq = new FakeQQ(), client = new CodexClient(config, quiet), bridge = new QQBridge(config, directory, qq, client, quiet);
  await bridge.start();
  try {
    await bridge.handleMessage(message('citation-format-probe'));
    await bridge.handleMessage(message('citation-format-probe', 'group', 'team'));
    assert.equal(qq.streams.length, 1); assert.match(qq.streams[0].updates.at(-1), /已读完😀/);
    assert.ok(qq.streams[0].updates.every(text => text.isWellFormed() && !text.includes('codex-file-citation')));
    assert.equal(qq.messages.filter(item => item.target.scope === 'c2c').length, 0, 'a successful normalized stream needs no duplicate static reply');
    assert.match(qq.messages.find(item => item.target.scope === 'group').text, /来源：来源😀.pdf/);
    assert.ok(qq.messages.every(item => !item.text.includes('codex-file-citation') && !item.text.includes(directory)));
    assert.equal(qq.files.length, 2); assert.ok(qq.files.every(file => file.fileName === '输出😀.txt'), 'source citations are never sent and repeated outputs are deduplicated');
    const trace = requireTrace(directory);
    assert.deepEqual(trace.find(item => item.environment).environment, { pythonUtf8: '1', pythonIoEncoding: 'utf-8' });
    assert.ok(trace.find(item => item.launch).launch.includes('shell_environment_policy.set.PYTHONIOENCODING="utf-8"'));
    assert.ok(trace.filter(item => item.method === 'turn/start').every(item => item.params.input.some(input => input.text?.includes('pypdf 或 pdfplumber'))));
  } finally { await bridge.close(); }
});

test('Completed generated images reach QQ before the final answer, deduplicate explicit sends and retain opt-out and failure feedback', { timeout: 10000 }, async () => {
  const directory = await temp(), config = configSchema.parse({ appId: 'fixture-app', appSecret: 'fixture-secret', cwd: directory,
    codexCommand: fixture, codexArgs: [directory], access: { c2cMode: 'open', groupMode: 'open' }, showToolResults: true });
  const qq = new FakeQQ(), client = new CodexClient(config, quiet), bridge = new QQBridge(config, directory, qq, client, quiet);
  await bridge.start();
  try {
    const first = bridge.handleMessage(message('auto-image-probe hold-image'));
    await waitFor(() => qq.files.length === 1 && bridge.broker.list().length === 1);
    assert.ok(bridge.status().sessions.find(session => session.scope === 'c2c').busy, 'image delivery does not wait for model text or turn completion');
    await bridge.handleMessage(message('1')); await first;
    assert.equal(qq.files.length, 1, 'terminal payload does not resend the completed image');
    await bridge.handleMessage(message('auto-image-probe explicit-send', 'group', 'team'));
    assert.equal(qq.files.length, 2, 'automatic and explicit delivery share the same file queue and deduplication');
    await bridge.handleMessage(message('auto-image-probe terminal-only'));
    assert.equal(qq.files.length, 3, 'terminal-only generation results are delivered without a final text message');
    await bridge.handleMessage(message('auto-image-probe failed-generation'));
    assert.equal(qq.files.length, 3, 'failed generations are not delivered');
    config.sendFile.sendPresentedFiles = false;
    await bridge.handleMessage(message('auto-image-probe'));
    assert.equal(qq.files.length, 3, 'the existing automatic delivery opt-out is respected');
    config.sendFile.sendPresentedFiles = true;
    qq.failNextFile = true;
    await bridge.handleMessage(message('auto-image-probe'));
    assert.equal(qq.files.length, 3);
    assert.equal(qq.messages.filter(item => item.text.includes('图片已生成，但发送到 QQ 失败')).length, 1, 'failed delivery reports once, keeps the image, and does not claim it was sent');

    assert.equal(config.imageGeneration.imageOnly, false);
    const imageOnly = configSchema.parse({ ...config, imageGeneration: { ...config.imageGeneration, imageOnly: true } });
    assert.equal(bridge.requiresRestart(imageOnly), false);
    bridge.applyThreadSettings(imageOnly);
    const textCount = qq.messages.length, streamCount = qq.streams.length;
    const muted = bridge.handleMessage(message('auto-image-probe with-reply hold-image'));
    await waitFor(() => qq.files.length === 4 && bridge.broker.list().length === 1);
    assert.equal(qq.messages.length, textCount, 'a pending question stays in the plugin conversation');
    assert.equal(bridge.broker.text(message('1')), false, 'a QQ message cannot answer a question only shown locally');
    bridge.submitLocal('c2c', 'alice', '1');
    await muted;
    assert.equal(qq.files.length, 4);
    assert.equal(qq.messages.length, textCount, 'no progress or terminal text accompanies the image');
    assert.equal(qq.streams.length, streamCount, 'text emitted before the image tool never opens a QQ stream');
    config.sendFile.sendPresentedFiles = false;
    await bridge.handleMessage(message('auto-image-probe with-reply terminal-only explicit-send', 'group', 'team'));
    assert.equal(qq.files.length, 5);
    assert.equal(qq.messages.length, textCount, 'an explicit send of the generated file triggers the same behavior');
    await bridge.handleMessage(message('auto-image-probe with-reply'));
    assert.equal(qq.files.length, 5);
    assert.equal(qq.messages.length, textCount, 'an unsent image does not cause a text fallback');
    config.sendFile.sendPresentedFiles = true;
    await bridge.handleMessage(message('auto-image-probe failed-generation with-reply'));
    assert.equal(qq.messages.length, textCount, 'generation failure does not send QQ text');
    qq.failNextFile = true;
    await bridge.handleMessage(message('auto-image-probe with-reply'));
    assert.equal(qq.files.length, 5);
    assert.equal(qq.messages.length, textCount, 'an upload failure does not send QQ text');
    const previousImages = qq.files.length;
    await bridge.handleMessage(message('auto-image-probe with-reply terminal-only'));
    assert.equal(qq.files.length, previousImages + 1);
    assert.equal(qq.messages.length, textCount, 'an image reported only at turn completion still suppresses earlier text');
    await bridge.handleMessage(message('link-only-image', 'group', 'team'));
    assert.equal(qq.files.length, previousImages + 2);
    assert.equal(qq.messages.length, textCount, 'delivery of an existing image suppresses its accompanying text');
    await bridge.handleMessage(message('ordinary text while image-only is enabled'));
    assert.equal(qq.messages.length, textCount + 1, 'a text-only reply is delivered once the turn is classified');
    assert.match(qq.messages.at(-1).text, /Codex fixture reply: ordinary text/);
    assert.equal(qq.streams.length, streamCount, 'text waits until no image can be added to the turn');
    const privateThread = bridge.status().sessions.find(session => session.scope === 'c2c').threadId;
    const history = JSON.parse(await readFile(bridge.storage.historyFile(message('').target, privateThread), 'utf8'));
    assert.ok(history.messages.some(item => item.role === 'assistant' && item.text.includes('图片生成完成')), 'image text remains in the local conversation');

    const question = bridge.handleMessage(message('local-question for a regular group reply', 'group', 'team'));
    await waitFor(() => qq.messages.at(-1).text.includes('选择导出格式'));
    const pending = bridge.broker.list()[0];
    await bridge.handleMessage(message(`/answer ${pending.token} 1`, 'group', 'team'));
    await question;
    assert.match(qq.messages.at(-1).text, /regular group reply/, 'ordinary questions and replies still reach QQ');

    bridge.applyThreadSettings(configSchema.parse({ ...config, imageGeneration: { ...config.imageGeneration, imageOnly: false } }));
    await bridge.handleMessage(message('auto-image-probe with-reply'));
    assert.equal(qq.files.length, previousImages + 3);
    assert.ok(qq.streams.length > streamCount, 'switching the setting off restores normal streaming');
    config.sendFile.sendPresentedFiles = false;
    const nativeImages = configSchema.parse({ ...config, imageGeneration: { ...config.imageGeneration, delivery: 'automatic' } });
    assert.equal(bridge.requiresRestart(nativeImages), false);
    bridge.applyThreadSettings(nativeImages);
    await bridge.handleMessage(message('auto-image-probe terminal-only'));
    assert.equal(qq.files.length, previousImages + 4, 'native image delivery can be enabled independently of automatic files');
    bridge.applyThreadSettings(configSchema.parse({ ...config, imageGeneration: { ...config.imageGeneration, imageOnly: true }, showToolResults: false }));
    const beforeMixed = qq.messages.length;
    await bridge.handleMessage(message('mixed-preview 使用方法', 'group', 'team'));
    assert.deepEqual(qq.files.slice(-2).map(file => file.fileName), ['export.zip', 'preview.jpg']);
    assert.equal(qq.messages.length, beforeMixed + 1, 'a ZIP and preview image retain one copy of the instructions');
    assert.match(qq.messages.at(-1).text, /使用方法/);
    qq.failNextFile = true;
    await bridge.handleMessage(message('mixed-preview missing archive', 'group', 'team'));
    assert.equal(qq.messages.length, beforeMixed + 1, 'an unsuccessful ZIP upload cannot turn a lone image into a mixed delivery');
    assert.ok(bridge.status().sessions.every(session => !session.busy && session.queued === 0));
  } finally { await bridge.close(); }
});

test('OpenAI image mode reuses the QQ thread, archives PNGs and preserves results when delivery fails', { timeout: 15000 }, async t => {
  const directory = await temp();
  const store = new ConfigStore(directory);
  const keyFile = join(directory, '.env.local');
  await writeFile(keyFile, 'OPENAI_API_KEY="fixture-image-key"\n');
  const config = store.update({ appId: 'fixture-app', appSecret: 'fixture-secret', cwd: directory, codexCommand: fixture,
    codexArgs: [directory], access: { c2cMode: 'open' }, imageGeneration: { keyFile }, showToolResults: true });
  const warnings = [];
  const qq = new FakeQQ(), client = new CodexClient(config, quiet);
  const bridge = new QQBridge(config, directory, qq, client, { ...quiet, warn: text => warnings.push(text) });
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jvWQAAAAASUVORK5CYII=';
  const request = t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ data: [{ b64_json: png }] })));
  const response = () => requireTrace(directory).filter(item => item.openaiImage).at(-1).openaiImage;
  const generated = () => JSON.parse(response().contentItems[0].text.split('\n')[1]);
  await bridge.start();
  try {
    assert.equal(config.imageGeneration.mode, 'codex');
    assert.equal(store.publicConfig().imageGeneration.keySource, 'file');
    assert.ok(!JSON.stringify(store.publicConfig()).includes('fixture-image-key'));
    await bridge.handleMessage(message('openai-image-probe'));
    assert.equal(response().success, false);
    assert.equal(request.mock.callCount(), 0);
    const threadId = bridge.status().sessions[0].threadId;

    const api = store.update({ imageGeneration: { mode: 'api', imageOnly: true } });
    assert.equal(bridge.requiresRestart(api), false);
    bridge.applyThreadSettings(api);
    const beforeText = qq.messages.length, beforeStreams = qq.streams.length;
    await bridge.handleMessage(message('openai-image-probe with-progress'));
    assert.equal(qq.messages.length, beforeText, 'API image delivery suppresses tool output and final text');
    assert.equal(qq.streams.length, beforeStreams);
    assert.equal(bridge.status().sessions[0].threadId, threadId);
    assert.equal(requireTrace(directory).filter(item => item.method === 'thread/resume').at(-1).params.config['features.image_generation'], false);
    const [url, options] = request.mock.calls[0].arguments;
    assert.equal(url, 'https://api.openai.com/v1/images/generations');
    assert.equal(options.headers.Authorization, 'Bearer fixture-image-key');
    assert.deepEqual(JSON.parse(options.body), { model: 'gpt-image-2.6-sunburst', prompt: 'A small blue square', output_format: 'png', size: '1024x1024' });
    const first = generated();
    assert.equal(first.sent, true);
    assert.equal(qq.files[0].path, first.path);
    assert.deepEqual(await readFile(first.path), Buffer.from(png, 'base64'));

    const networkError = code => new TypeError('fetch failed', { cause: Object.assign(new Error('private proxy details'), { code }) });
    request.mock.mockImplementationOnce(async () => { throw networkError('UND_ERR_CONNECT_TIMEOUT'); });
    qq.failNextFile = true;
    await bridge.handleMessage(message(`openai-image-probe\n${first.path}`));
    assert.equal(request.mock.callCount(), 3, 'a connection timeout retries the edit once');
    assert.ok(warnings.some(text => text.includes('UND_ERR_CONNECT_TIMEOUT')));
    const [editUrl, editOptions] = request.mock.calls[2].arguments;
    assert.equal(editUrl, 'https://api.openai.com/v1/images/edits');
    assert.equal(editOptions.body.get('image[]').type, 'image/png');
    const second = generated();
    assert.equal(second.sent, false);
    assert.match(second.deliveryError, /fixture file delivery unavailable/);
    assert.equal(qq.messages.length, beforeText, 'API delivery failure stays in the local tool result');
    const archived = JSON.parse(await readFile(bridge.storage.historyFile(message('').target, threadId), 'utf8'));
    assert.ok(archived.messages.some(item => item.files?.some(file => file.path === second.path && file.image)));

    request.mock.mockImplementationOnce(async () => { throw networkError('UND_ERR_SOCKET'); });
    await bridge.handleMessage(message('openai-image-probe'));
    assert.equal(response().success, false);
    assert.match(response().contentItems[0].text, /UND_ERR_SOCKET.*无法确认请求是否已受理/);
    assert.doesNotMatch(response().contentItems[0].text, /private proxy details/);
    assert.equal(request.mock.callCount(), 4, 'a possibly submitted generation is not replayed');
    assert.equal(qq.messages.length, beforeText, 'a failed API generation cannot trigger a fallback text reply');

    await bridge.manageSession('c2c', 'alice', 'configure', { imageMode: 'codex' });
    assert.equal(store.read().imageGeneration.mode, 'api');
    assert.equal(new SessionStore(directory).get('fixture-app:c2c:alice').imageMode, 'codex');
    await bridge.handleMessage(message('auto-image-probe terminal-only'));
    assert.equal(bridge.status().sessions[0].threadId, threadId);
    assert.equal(bridge.status().sessions[0].imageSettings.mode, 'codex');
    assert.equal(requireTrace(directory).filter(item => item.method === 'thread/resume').at(-1).params.config['features.image_generation'], true);
    assert.equal(request.mock.callCount(), 4);
    assert.equal(qq.files.length, 2);

    await bridge.manageSession('c2c', 'alice', 'configure', { imageMode: '' });
    assert.equal(bridge.status().sessions[0].imageSettings.mode, 'api');
    bridge.applyThreadSettings(store.update({ imageGeneration: { delivery: 'manual' } }));
    await bridge.handleMessage(message('openai-image-probe link-result'));
    assert.equal(generated().sent, false);
    assert.deepEqual(await readFile(generated().path), Buffer.from(png, 'base64'));
    assert.equal(qq.files.length, 2, 'an image output link does not bypass on-demand delivery when automatic files are enabled');
    const beforeExplicit = qq.messages.length;
    await bridge.handleMessage(message('openai-image-probe explicit-send'));
    assert.equal(generated().sent, false, 'the image generation tool respects the automatic delivery setting');
    assert.equal(requireTrace(directory).findLast(item => item.openaiImageExplicit).openaiImageExplicit.success, true);
    assert.equal(qq.files.length, 3);
    assert.equal(qq.messages.length, beforeExplicit, 'sending the API result explicitly still suppresses text');
    assert.equal(bridge.status().sessions[0].threadId, threadId);

    const imageInput = message('Describe this incoming image in words');
    const bytes = Buffer.from(png, 'base64');
    imageInput.attachments = [{ filename: 'incoming.png', content_type: 'image/png', size: bytes.length, url: 'https://example.invalid/incoming.png' }];
    request.mock.mockImplementationOnce(async () => new Response(bytes, { headers: { 'content-type': 'image/png' } }));
    await bridge.handleMessage(imageInput);
    assert.ok(requireTrace(directory).findLast(item => item.method === 'turn/start').params.input.some(item => item.type === 'localImage'));
    assert.equal(qq.messages.length, beforeExplicit + 1, 'receiving an image does not mute a text response in API mode');
    assert.match(qq.messages.at(-1).text, /Describe this incoming image in words/);
  } finally { await bridge.close(); }
});

test('Browser page reads and login checks use desktop CUA, preserve tabs, route exact URLs and retain permission/error boundaries', { timeout: 10000 }, async t => {
  const directory = await temp();
  const runtime = join(process.env.CODEX_HOME, 'plugins/cache/openai-bundled/unified-computer-use/0.0.1');
  await mkdir(runtime, { recursive: true }); await mkdir(join(directory, 'codex-home'));
  await writeFile(join(runtime, '.mcp.json'), JSON.stringify({ mcpServers: { cua_repl: { command: process.execPath, args: [resolve('tests/fixtures/browser-server.mjs'), directory], enabled: true } } }));
  const previous = Object.fromEntries(['BROWSER_USE_ACCESS_EXECUTOR_ID', 'BROWSER_USE_ACCESS_PIPE_PATH', 'BROWSER_USE_ACCESS_VERIFYING_IDENTITY'].map(key => [key, process.env[key]]));
  Object.assign(process.env, { BROWSER_USE_ACCESS_EXECUTOR_ID: '["fixture-desktop","native-browser-plugin"]', BROWSER_USE_ACCESS_PIPE_PATH: 'fixture-pipe', BROWSER_USE_ACCESS_VERIFYING_IDENTITY: 'fixture-key' });
  const claims = { 'https://api.openai.com/auth': { chatgpt_account_id: 'fixture-account', chatgpt_user_id: 'fixture-user' } };
  await writeFile(join(directory, 'codex-home/auth.json'), JSON.stringify({ auth_mode: 'chatgpt', tokens: { account_id: 'fixture-account', id_token: 'e30.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.signature' } }));
  const access = new BrowserAccess(directory, async () => ({ threadId: 'bound-desktop', turnId: 'completed-desktop-turn' }));
  const calls = () => readFileSync(join(directory, 'browser-calls.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  const mode = value => writeFile(join(directory, 'browser-state.json'), JSON.stringify(value));
  let bridge, controller;
  t.after(async () => { await bridge?.close(); await controller?.dispose(); await access.close(); for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } await rm(runtime, { recursive: true }); });
  await mode({ snapshot: '- button "Account menu":\n- link "Profile":\n  - /url: /fixture_user\nSecret page body stays local' });
  const signedIn = await access.inspect('https://x.com/?private=hidden');
  assert.equal(signedIn.state, 'signed_in'); assert.equal(signedIn.account, '@fixture_user');
  assert.doesNotMatch(JSON.stringify(signedIn), /Secret page body|private=hidden/);
  assert.ok(calls().every(call => call.meta.session_id === 'bound-desktop' && call.meta.turn_id === 'completed-desktop-turn'));
  assert.deepEqual(calls()[0].identity, ['fixture-desktop', 'fixture-account', 'fixture-user']);
  assert.ok(!calls().some(call => call.code.includes('.close()')), 'existing user tabs remain open');
  await mode({ tabs: [], url: 'https://x.com/i/flow/login', snapshot: '- heading "Sign in to X"\n- textbox "Password"' });
  assert.equal((await access.inspect('https://x.com/')).state, 'signed_out');
  assert.equal(calls().filter(call => call.code.includes('.close()')).length, 1, 'only the temporary check tab is closed');
  await mode({ snapshot: '- heading "Forbidden"\n403' }); assert.equal((await access.inspect('https://x.com/')).state, 'unknown');
  await mode({ error: 'Local browser use is disabled in Work settings' });
  const denied = await access.inspect('https://x.com/'); assert.equal(denied.state, 'unknown'); assert.match(denied.reason, /disabled/);
  const count = calls().length; assert.equal((await access.inspect('file:///private')).state, 'unknown'); assert.equal(calls().length, count);
  const article = '- button "Account menu":\n- article "Latest post":\n  - text: 已登录网页正文 🐱\n  - link "Post":\n    - /url: /author/status/123\n' + '字🐱'.repeat(1000);
  await mode({ url: 'https://x.com/author', snapshot: article });
  const beforeRead = calls().length;
  const page = await access.read('https://x.com/author', 1000);
  assert.equal(page.status, 'ok'); assert.equal(page.login.state, 'signed_in'); assert.match(page.content, /已登录网页正文/);
  assert.equal(page.truncated, true); assert.equal(Array.from(page.content).length, 1000); assert.ok(!page.content.endsWith('\uD83D'));
  assert.ok(calls().slice(beforeRead).some(call => call.code.includes('createBrowserTab') && call.code.includes('https://x.com/author')), 'reading another path does not silently reuse the existing homepage');
  assert.ok(calls().slice(beforeRead).some(call => call.code === 'await qqLoginTab.close();'), 'only the newly created read tab is closed');
  const exactStart = calls().length;
  await mode({ tabs: [{ id: 'exact-profile', url: 'https://x.com/author' }], url: 'https://x.com/author', snapshot: article });
  assert.equal((await access.read('https://x.com/author')).status, 'ok');
  assert.ok(!calls().slice(exactStart).some(call => call.code.includes('createBrowserTab') || call.code.includes('.close()')), 'an exact user tab is read without navigation or closure');
  await mode({ tabs: [], url: 'https://x.com/author', snapshot: article });
  assert.equal((await access.read('https://twitter.com/author')).status, 'ok', 'canonical Twitter redirects retain authenticated reading');
  await mode({ tabs: [], url: 'https://www.bilibili.com/video/example', snapshot: '- heading "Video details"\n- text: 视频页面可见介绍' });
  assert.equal((await access.read('https://bilibili.com/video/example')).status, 'ok', 'www canonical redirects retain the requested site');
  const loading = '- button "Account menu":\n- progressbar "Loading posts by @author":';
  await mode({ url: 'https://x.com/author', snapshots: [loading, '- region "Author posts":\n  - progressbar:', article] });
  assert.match((await access.read('https://x.com/author')).content, /已登录网页正文/);
  assert.ok(calls().some(call => call.code.includes('.waitFor(') && call.code.includes('Loading posts by @author')), 'wait for the observed content loader rather than returning navigation as an article');
  assert.ok(calls().some(call => call.code.includes('"region"') && call.code.includes('Author posts')), 'handle profile-shell and timeline loading as distinct observed stages');
  await mode({ url: 'https://x.com/author', snapshot: loading });
  const pending = await access.read('https://x.com/author'); assert.equal(pending.status, 'unavailable'); assert.equal(pending.content, ''); assert.match(pending.reason, /仍在加载/);
  await mode({ url: 'https://x.com/author', snapshot: '- button "Account menu":\n- text: Something went wrong. Try reloading.' });
  const partial = await access.read('https://x.com/author'); assert.equal(partial.status, 'blocked'); assert.equal(partial.login.state, 'signed_in', 'timeline access errors do not erase visible account login evidence');
  await mode({ url: 'https://x.com/author', snapshot: '- heading "Forbidden"\n403' });
  const blocked = await access.read('https://x.com/author'); assert.equal(blocked.status, 'blocked'); assert.equal(blocked.login.state, 'unknown'); assert.equal(blocked.content, '');
  await mode({ url: 'https://other.example/login', snapshot: article });
  assert.equal((await access.read('https://x.com/author')).status, 'unavailable', 'unrelated redirects are not returned as target content');
  await mode({ error: 'Local browser use is disabled in Work settings' });
  assert.equal((await access.read('https://x.com/author')).status, 'unavailable');
  const invalidStart = calls().length;
  assert.equal((await access.read('file:///private')).status, 'unavailable');
  assert.equal((await access.read('https://x.com/author', 0)).status, 'unavailable');
  assert.equal(calls().length, invalidStart);
  await mode({ snapshot: '- button "Account menu":\n- link "Profile":\n  - /url: /fixture_user' });
  const config = configSchema.parse({ appId: 'browser-fixture', appSecret: 'fixture-secret', cwd: directory, codexCommand: fixture, codexArgs: [directory], sandbox: 'danger-full-access', access: { c2cMode: 'open' } });
  const qq = new FakeQQ(); const client = new CodexClient(config, quiet);
  bridge = new QQBridge(config, directory, qq, client, quiet, undefined, (_target, url, action, maxChars) => action === 'read' ? access.read(url, maxChars) : access.inspect(url));
  await bridge.start(); await bridge.handleMessage(message('browser-login-check'));
  const result = requireTrace(directory).find(item => item.browserLogin).browserLogin;
  assert.equal(result.success, true); assert.match(JSON.stringify(result.contentItems), /signed_in/);
  const turn = requireTrace(directory).find(item => item.method === 'turn/start');
  assert.ok(turn.params.input.some(item => item.text?.includes('调用 qqbot_browser')));
  assert.ok(turn.params.input.some(item => item.text?.includes('action="read"') && item.text.includes('403')));
  await mode({ url: 'https://x.com/author', snapshot: article });
  await bridge.handleMessage(message('browser-read-check'));
  const readResult = requireTrace(directory).find(item => item.browserRead).browserRead;
  assert.equal(readResult.success, true); assert.match(JSON.stringify(readResult.contentItems), /已登录网页正文/);
  const readPage = JSON.parse(readResult.contentItems[0].text);
  assert.equal(readPage.status, 'ok'); assert.equal(Array.from(readPage.content).length, 1200);
  const store = new ConfigStore(directory); store.update(config); controller = new BotController(store, quiet);
  new SessionStore(directory).set('browser-fixture:c2c:alice', { threadId: 'retained-thread', sandbox: 'read-only' });
  await assert.rejects(controller.invoke('browser', { scope: 'c2c', target_id: 'alice', url: 'https://x.com/' }), /完全访问/);
  await assert.rejects(controller.invoke('browser', { scope: 'c2c', target_id: 'alice', url: 'https://x.com/author', action: 'read' }), /完全访问/);
  store.update({ desktopControl: false }); await assert.rejects(controller.invoke('browser', { scope: 'c2c', target_id: 'alice', url: 'https://x.com/' }), /已关闭/);
  const { desktopFixture } = await import('./fixtures/desktop-server.mjs');
  const desktop = await desktopFixture(directory); t.after(() => desktop.close());
  store.update({ desktopControl: true });
  new SessionStore(directory).set('browser-fixture:c2c:alice', { threadId: 'retained-thread', sandbox: 'danger-full-access' });
  await controller.invoke('desktopAttach', { pipePath: desktop.pipePath, threadId: desktop.owner,
    browserEnvironment: Object.fromEntries(Object.keys(previous).map(key => [key, process.env[key]])) });
  const binding = JSON.parse(await readFile(join(directory, 'desktop-attachment.json'), 'utf8'));
  assert.equal(binding.threadId, desktop.owner); assert.equal(binding.browserEnvironment.BROWSER_USE_ACCESS_PIPE_PATH, 'fixture-pipe');
  assert.ok(!JSON.stringify(controller.status()).includes('fixture-key'), 'persisted browser routing is never included in public status');
  const routingEnvironment = Object.fromEntries(['CODEX_APP_TOOLS_PIPE_PATH', 'CODEX_THREAD_ID', 'CODEX_SESSION_ID', ...Object.keys(previous)].map(key => [key, process.env[key]]));
  try {
    for (const key of Object.keys(routingEnvironment)) delete process.env[key];
    await controller.dispose(); controller = new BotController(store, quiet);
    await mode({ url: 'https://x.com/author', snapshot: article });
    const restored = await controller.invoke('browser', { scope: 'c2c', target_id: 'alice', url: 'https://x.com/author', action: 'read', max_chars: 1200 });
    assert.equal(restored.status, 'ok'); assert.match(restored.content, /已登录网页正文/);
    assert.equal(calls().at(-1).meta.thread_id, desktop.owner, 'the restored browser still uses the verified desktop caller');
    const authPath = join(directory, 'codex-home/auth.json'); const originalAuth = await readFile(authPath, 'utf8');
    try {
      const changed = JSON.parse(originalAuth); changed.tokens.account_id = 'different-account'; await writeFile(authPath, JSON.stringify(changed));
      const rejected = await controller.invoke('browser', { scope: 'c2c', target_id: 'alice', url: 'https://x.com/author', action: 'read' });
      assert.equal(rejected.status, 'unavailable'); assert.match(rejected.reason, /账号|身份/);
    } finally { await writeFile(authPath, originalAuth); }
  } finally { for (const [key, value] of Object.entries(routingEnvironment)) if (value === undefined) delete process.env[key]; else process.env[key] = value; }
});

test('Turn durations survive history reads, exclude ongoing turns and appear in idle QQ status without model calls', async () => {
  const directory = await temp(), store = new ConfigStore(directory), qq = new FakeQQ();
  const config = store.update({ appId: 'timing', appSecret: 'fixture-secret', cwd: directory, codexCommand: fixture, codexArgs: [directory],
    access: { c2cMode: 'open', groupMode: 'open', permissionMode: 'owner', ownerId: 'alice' } });
  const sessions = new SessionStore(directory);
  sessions.set('timing:c2c:alice', { threadId: 'private' });
  sessions.set('timing:group:team', { threadId: 'group' });
  const turn = (id, fields) => ({ id, status: 'completed', ...fields, items: [
    { id: 'user-' + id, type: 'userMessage', content: [{ type: 'text', text: 'question' }] },
    { id: 'reply-' + id, type: 'agentMessage', text: 'reply', phase: 'final_answer' },
  ] });
  await writeFile(join(directory, 'thread-history.json'), JSON.stringify({
    private: [
      turn('missing', {}), turn('invalid', { startedAt: 13, completedAt: 12, durationMs: -1 }),
      turn('running', { status: 'inProgress', startedAt: 12, durationMs: 1200 }),
      turn('failed', { status: 'failed', startedAt: 12, completedAt: 14, error: { message: 'test error' } }),
      turn('zero', { durationMs: 0 }),
      turn('timed', { startedAt: 12, completedAt: 165, durationMs: 154320 }),
    ],
    group: [turn('stopped', { status: 'interrupted', startedAt: 25, completedAt: 3690 })],
  }));
  const bridge = new QQBridge(config, directory, qq, new CodexClient(config, quiet), quiet);
  const controller = new BotController(store, quiet);
  await bridge.start(); controller.bridge = bridge;
  try {
    const page = await controller.conversation('c2c', 'alice');
    assert.deepEqual(page.activities.filter(a => a.kind === 'turnStatus').map(a => [a.turnId, a.durationMs]),
      [['failed', 2000], ['zero', 0], ['timed', 154320]]);
    assert.equal(page.messages.at(-1).text, 'reply', 'duration never changes reply text');
    await bridge.handleMessage(message('/bot-status'));
    assert.match(qq.messages.at(-1).text, /上一轮用时 2 分 34 秒/);
    await bridge.handleMessage(message('/bot-status', 'group', 'team'));
    assert.match(qq.messages.at(-1).text, /上一轮用时 1 小时 1 分 5 秒（已中止）/);
    assert.doesNotMatch(qq.messages.at(-1).text, /OpenID|alice|question/);
    assert.equal(qq.messages.length, 2);
    const trace = requireTrace(directory);
    assert.ok(!trace.some(e => e.method === 'turn/start'));
    const lastRead = trace.filter(e => e.method === 'thread/turns/list').at(-1);
    assert.equal(lastRead.params.limit, 1);
    assert.equal(lastRead.params.itemsView, 'notLoaded');
  } finally { await bridge.close(); }
});

test('A refused model dependency has one bounded retry, keeps upstream errors intact and recovers on a new request', async () => {
  const agent = new MockAgent(); agent.disableNetConnect();
  const upstream = agent.get('https://chatgpt.com');
  const relay = await openResponsesTransport(quiet, agent);
  const route = { path: '/backend-api/codex/responses', method: 'POST' };
  const post = () => fetch(relay.url + '/responses', { method: 'POST', body: '{}' });
  try {
    for (let i = 0; i < 2; i++) upstream.intercept(route).replyWithError(Object.assign(new Error('private'), { code: 'ECONNREFUSED' }));
    upstream.intercept(route).reply(200, 'back');
    const refused = await post();
    assert.equal(refused.status, 400, 'a local refusal must be terminal for the Codex stream retry loop');
    assert.equal(await refused.text(), 'Model connection failed (ECONNREFUSED)');
    assert.equal(relay.network.snapshot()[0].count, 2);
    assert.equal(await (await post()).text(), 'back');
    assert.ok(relay.network.snapshot()[0].recoveredAt);
    upstream.intercept(route).reply(502, 'real upstream error');
    const failed = await post();
    assert.equal(failed.status, 502);
    assert.equal(await failed.text(), 'real upstream error');
    agent.assertNoPendingInterceptors();
  } finally { relay.close(); await agent.close(); }
});

test('QQ hides local relay URLs, reports a failed turn once and restores the current thread time on restart', async () => {
  const directory = await temp(), qq = new FakeQQ();
  const config = configSchema.parse({ appId: 'relay', cwd: directory, codexCommand: fixture, codexArgs: [directory],
    access: { c2cMode: 'open' }, streaming: false });
  const open = () => new QQBridge(config, directory, qq, new CodexClient(config, quiet), quiet);
  let bridge = open();
  try {
    await bridge.start();
    await bridge.handleMessage(message('relay-refused-probe'));
    const session = bridge.status().sessions[0];
    assert.equal(qq.messages.length, 1);
    assert.match(qq.messages[0].text, /连接被拒绝.*代理/);
    assert.doesNotMatch(qq.messages[0].text, /127\.0\.0\.1|private-relay|424|400|ECONNREFUSED/);
    assert.equal(qq.messages[0].text, '处理失败：' + session.lastError);
    const file = join(session.storage.history, session.threadId + '.json');
    assert.equal(JSON.parse(await readFile(file, 'utf8')).messages.at(-1).text, qq.messages[0].text);
    await bridge.close();
    const fixtureHistory = join(directory, 'thread-history.json');
    const data = JSON.parse(await readFile(fixtureHistory, 'utf8'));
    data[session.threadId].unshift({ id: 'old', status: 'failed', completedAt: 1797300123, items: [],
      error: { message: 'unexpected status 502 Bad Gateway: Model connection failed, url: http://127.0.0.1:8888/private-relay/responses' } });
    const saved = new SessionStore(directory);
    saved.set('relay:group:restored', { threadId: 'new-thread', previousThreadId: 'old-thread' });
    data['new-thread'] = [];
    data['old-thread'] = [{ id: 'original', status: 'completed', startedAt: 1797100123, items: [] }];
    await writeFile(fixtureHistory, JSON.stringify(data));
    bridge = open();
    await bridge.start();
    const sessions = bridge.status().sessions;
    assert.equal(sessions.find(s => s.peerId === 'alice').lastActive, 1797400123000);
    assert.equal(sessions.find(s => s.peerId === 'restored').lastActive, 1797100123000);
    const history = JSON.parse(await readFile(file, 'utf8'));
    assert.match(history.messages.find(m => m.turnId === 'old').text, /网络或代理/);
    assert.doesNotMatch(JSON.stringify(history), /private-relay/);
    assert.equal(qq.messages.length, 1, 'restoring the history never resubmits the failed message');
  } finally { await bridge.close(); }
});

test('QQ network health separates the model catalog, recovers early connect failures and never replays an uncertain POST', async () => {
  const agent = new MockAgent(); agent.disableNetConnect();
  const upstream = agent.get('https://chatgpt.com');
  const messages = [];
  const relay = await openResponsesTransport({ ...quiet, info: text => messages.push(text), warn: text => messages.push(text) }, agent);
  const fail = code => Object.assign(new Error('fixture-sensitive-value'), { code });
  const models = { path: '/backend-api/codex/models', method: 'GET' };
  const turn = { path: '/backend-api/codex/responses', method: 'POST' };
  const submit = () => fetch(relay.url + '/responses', { method: 'POST', body: '{}', headers: { authorization: 'Bearer fixture-secret' } });
  try {
    upstream.intercept(models).replyWithError(fail('ECONNREFUSED'));
    upstream.intercept(models).reply(200, '{}');
    assert.equal((await fetch(relay.url + '/models')).status, 200);
    assert.equal(relay.network.snapshot()[0].label, '模型列表');
    assert.ok(relay.network.snapshot()[0].recoveredAt);
    upstream.intercept(models).replyWithError(fail('ECONNREFUSED'));
    assert.equal((await fetch(relay.url + '/models')).status, 502, 'per-route cooldown bounds retries');
    upstream.intercept(turn).replyWithError(fail('ECONNRESET'));
    upstream.intercept(turn).reply(200, 'next');
    assert.equal((await submit()).status, 502);
    assert.equal(relay.network.snapshot()[1].code, 'ECONNRESET');
    assert.equal(await (await submit()).text(), 'next');
    const [catalog, dialog] = relay.network.snapshot();
    assert.equal(catalog.recoveredAt, undefined, 'dialog success cannot heal a catalog outage');
    assert.ok(dialog.recoveredAt);
    assert.equal(dialog.label, '对话请求');
    upstream.intercept(turn).replyWithError(fail('ECONNREFUSED'));
    upstream.intercept(turn).reply(200, 'accepted');
    assert.equal(await (await submit()).text(), 'accepted');
    upstream.intercept(turn).reply(429, 'fixture-sensitive-value');
    assert.equal((await submit()).status, 429);
    assert.equal(relay.network.snapshot()[1].code, 'HTTP 429');
    assert.doesNotMatch(JSON.stringify([messages, relay.network.snapshot()]), /fixture-secret|fixture-sensitive-value/);
    agent.assertNoPendingInterceptors();
  } finally { relay.close(); await agent.close(); }
});

test('QQ Responses HTTP trims only previous media and preserves the current turn and streamed response', async () => {
  const media = () => randomBytes(440000).toString('base64');
  const image = () => ({ type: 'input_image', image_url: 'data:image/png;base64,' + media() });
  const note = { type: 'input_text', text: 'archived at files/old.png' };
  const current = { role: 'user', content: [image(), { type: 'input_text', text: '[QQ Bot 本轮文件目录]\nfiles' }] };
  const result = { type: 'custom_tool_call_output', call_id: 'fresh', output: [image()] };
  const input = [
    { role: 'user', content: [note, image()] },
    { type: 'custom_tool_call_output', call_id: 'old', output: [note, { type: 'input_audio', audio_url: 'data:audio/wav;base64,' + media() }] },
    current, result,
  ];
  const payload = Buffer.from(JSON.stringify({ model: 'fixture', stream: true, input }));
  const original = zstdCompressSync(payload);
  const unknown = Buffer.from(JSON.stringify({ input: input.slice(0, 2) }));
  assert.equal((await reduceHistoryMedia(unknown)).body, unknown);
  const plain = await reduceHistoryMedia(payload);
  assert.equal(plain.removed, 2);
  const mock = new MockAgent(); mock.disableNetConnect();
  let forwarded;
  mock.get('https://chatgpt.com').intercept({ path: '/backend-api/codex/responses', method: 'POST',
    headers: { authorization: 'Bearer synthetic', 'content-encoding': 'zstd' } }).reply(200, opts => {
    forwarded = zstdDecompressSync(opts.body);
    return 'data: first\n\ndata: second\n\n';
  }, { headers: { 'content-type': 'text/event-stream', 'x-request-id': 'fixture' } });
  const relay = await openResponsesTransport(quiet, mock);
  try {
    assert.equal((await fetch(relay.url + '/unknown')).status, 404);
    const response = await fetch(relay.url + '/responses', { method: 'POST', body: original,
      headers: { authorization: 'Bearer synthetic', 'content-encoding': 'zstd', 'content-type': 'application/json' } });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('x-request-id'), 'fixture');
    assert.equal(await response.text(), 'data: first\n\ndata: second\n\n');
    assert.ok(forwarded.equals(plain.body) && forwarded.length < payload.length * 0.55);
    const trimmed = JSON.parse(forwarded);
    assert.deepEqual(trimmed.input.slice(2), [current, result]);
    assert.deepEqual(trimmed.input[0].content[0], note);
    assert.equal(trimmed.input[0].content[1].type, 'input_text');
    assert.equal(trimmed.input[1].call_id, 'old');
    assert.equal(trimmed.input[1].output[1].type, 'input_text');
  } finally { relay.close(); await mock.close(); }
});

test('QQ → real JSONL child process: isolation, streaming, approvals, questions, file delivery, cancel and resume', { timeout: 30000 }, async t => {
  const directory = await temp();
  let quoteDownloads = 0, quoteMediaExpired = false, contextDownloads = 0, contextMediaExpired = false;
  let releaseContextDownload, contextDownloadStarted = false;
  const quoteHttp = createServer((request, response) => {
    if (request.url === '/answer-source.ai') { response.end('%PDF-1.6 fixture'); return; }
    if (request.url.startsWith('/context-')) {
      contextDownloads++;
      if (contextMediaExpired || request.url === '/context-expired.png') { response.writeHead(410); response.end(); return; }
      const send = () => { response.setHeader('content-type', request.url.endsWith('.txt') ? 'text/plain' : 'image/png'); response.end(Buffer.from('ordinary context file')); };
      if (request.url === '/context-slow.png') { contextDownloadStarted = true; releaseContextDownload = send; } else send();
      return;
    }
    quoteDownloads++;
    if (quoteMediaExpired || request.url === '/expired.png') { response.writeHead(410); response.end(); }
    else { response.setHeader('content-type', 'image/png'); response.end(Buffer.from('quoted-image-fixture')); }
  });
  await new Promise(resolve => quoteHttp.listen(0, '127.0.0.1', resolve));
  t.after(async () => { quoteHttp.closeAllConnections(); await new Promise(resolve => quoteHttp.close(resolve)); });
  const quoteBase = `http://127.0.0.1:${quoteHttp.address().port}`;
  const fullQuote = '引用完整正文-' + '完整资料'.repeat(180) + '-引用末尾';
  const quoteImage = { content_type: 'image/png', filename: 'quoted.png', size: 20, url: quoteBase + '/quoted.png' };
  const contextImage = { content_type: 'image/png', filename: 'context-picture.png', size: 21, url: quoteBase + '/context-picture.png' };
  const passiveContextImage = { ...message('普通图片', 'group', 'team', 'alice'), attachments: [contextImage], shouldAnswer: false };
  await writeFile(join(directory, 'report.txt'), 'requested report');
  await writeFile(join(directory, 'report.png'), 'image-fixture');
  await writeFile(join(directory, 'sessions.json'), JSON.stringify({ 'fixture-app:c2c:alice': { threadId: 'legacy-personal-thread' } }));
  const config = configSchema.parse({ appId: 'fixture-app', appSecret: 'do-not-return', cwd: directory, codexCommand: fixture, codexArgs: [directory],
    directPrompt: 'default-private-role', groupPrompt: 'default-group-role',
    access: { c2cMode: 'allowlist', c2cAllow: ['alice', 'bob'], groupMode: 'allowlist', groupAllow: ['team'] },
    presets: { coding: { name: 'Coding', model: 'fixture-model', prompt: 'preset-fixture-prompt', skills: ['fixture-skill'] } } });
  const qq = new FakeQQ();
  const client = new CodexClient(config, quiet);
  const warnings = [];
  const bridge = new QQBridge(config, directory, qq, client, { ...quiet, warn: text => warnings.push(text) });
  await client.start();
  const legacyImages = client.generatedImageDirectory('legacy-personal-thread');
  await mkdir(legacyImages, { recursive: true });
  const legacyImage = join(legacyImages, 'old-image.png'); await writeFile(legacyImage, 'existing generated image');
  await bridge.start();
  try {
    assert.ok((await realpath(legacyImage)).startsWith(bridge.storage.paths(message('').target).files), 'existing generated images migrate while their original paths remain usable');
    assert.equal(await readFile(legacyImage, 'utf8'), 'existing generated image');
    await bridge.handleMessage(message('unauthorized', 'c2c', 'mallory', 'mallory'));
    assert.equal(bridge.status().sessions.length, 1, 'only the pre-existing session is present');
    assert.ok(!bridge.status().sessions.some((session) => session.peerId === 'mallory'));
    await bridge.handleMessage(message('hello'));
    let first = bridge.status().sessions[0].threadId;
    assert.notEqual(first, 'legacy-personal-thread');
    assert.equal(bridge.status().sessions[0].previousThreadId, 'legacy-personal-thread');
    assert.equal(qq.streams[0].updates.at(-1), 'Codex fixture reply: hello');
    assert.equal(qq.streams[0].completeCount, 1);
    assert.equal(qq.messages.length, 0, 'streamed reply must not be duplicated as static');
    assert.equal(requireTrace(directory).find(item => item.method === 'thread/start').params.modelProvider, 'qqbot-openai-http', 'the default OpenAI connection skips repeated WebSocket handshakes');
    assert.ok(requireTrace(directory).find(item => item.launch).launch.some(arg => arg.includes('supports_websockets=false')));
    assert.ok(requireTrace(directory).find(item => item.launch).launch.includes('notify=[]'), 'QQ replies do not invoke desktop notification commands');
    await client.call('thread/start', { modelProvider: 'fixture', ephemeral: true });
    assert.equal(requireTrace(directory).filter(item => item.method === 'thread/start').at(-1).params.modelProvider, 'fixture', 'custom provider selection is preserved');
    bridge.submitLocal('c2c', 'alice', 'continue from desktop');
    await waitFor(() => !bridge.status().sessions.find((item) => item.peerId === 'alice').queued);
    assert.equal(bridge.status().sessions.find((item) => item.peerId === 'alice').threadId, first, 'the desktop continues the same QQ AI thread');
    assert.ok(qq.streams.some((stream) => stream.updates.some((text) => text.includes('continue from desktop'))), 'desktop AI replies are also sent to QQ');
    assert.equal(bridge.status().sessions.find((item) => item.peerId === 'alice').settings.preset, '', 'new session settings inherit the global preset');
    const task = bridge.handleMessage(message('approve-question-file', 'group', 'team'));
    await waitFor(() => bridge.broker.list().length === 1);
    const queuedInput = message('queued group question', 'group', 'team', 'bob');
    const queuedTask = bridge.handleMessage(queuedInput);
    await bridge.handleMessage({ ...message('future passive group message', 'group', 'team', 'bob'), shouldAnswer: false });
    let pending = bridge.broker.list()[0];
    const data = qq.messages.at(-1).opts.keyboard.content.rows[0].buttons[0].action.data;
    assert.equal(bridge.handleInteraction({ target: pending.target, senderId: 'mallory', data }), false);
    assert.equal(bridge.handleInteraction({ target: pending.target, senderId: 'alice', data }), true);
    assert.equal(bridge.handleInteraction({ target: pending.target, senderId: 'alice', data }), false, 'stale approval must be rejected');
    await waitFor(() => bridge.broker.list().length === 1 && bridge.broker.list()[0].token !== pending.token);
    pending = bridge.broker.list()[0];
    await bridge.handleMessage({ ...message(`/answer ${pending.token} 2`, 'group', 'team'), shouldAnswer: false });
    await waitFor(() => bridge.broker.list().some(item => item.text === '请上传源文件'));
    const upload = { ...message('', 'group', 'team'), shouldAnswer: false, messageIndex: 'source-answer',
      attachments: [{ filename: '源文件.ai', content_type: 'file', size: 16, url: quoteBase + '/answer-source.ai' }] };
    await bridge.handleMessage(upload);
    await task;
    await queuedTask;
    const sourceReply = requireTrace(directory).find(item => item.sourceReply).sourceReply;
    assert.equal(sourceReply.success, true);
    const source = JSON.parse(sourceReply.contentItems[0].text.split('\n')[1]).files[0];
    assert.equal(source.name, '源文件.ai');
    assert.equal(await readFile(source.path, 'utf8'), '%PDF-1.6 fixture');
    const groupStorage = bridge.status().sessions.find(item => item.peerId === 'team').storage;
    const archive = (await readFile(join(groupStorage.directory, 'group-messages.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
    assert.equal(archive.findLast(item => item.id === upload.contextId).files[0].path, source.path);
    const queuedTurn = requireTrace(directory).find(item => item.method === 'turn/start' && currentText(item).includes('queued group question'));
    assert.ok(!groupContext(queuedTurn).messages.some(item => item.text.includes('future passive group message')), 'queued requests do not receive user messages that arrived later');
    assert.ok(groupContext(queuedTurn).messages.some(item => item.role === 'assistant'), 'the previous task reply is available when the queued task begins');
    assert.ok(queuedTurn.params.input[0].text.startsWith('[QQ Bot 群聊上下文：'), 'received group history is read before the current question');
    assert.equal(groupContext(queuedTurn).currentMessageId, queuedInput.contextId);
    assert.equal(qq.files.length, 1);
    assert.equal(qq.files[0].target.targetId, 'team');
    assert.notEqual(bridge.status().sessions.find((item) => item.scope === 'group').threadId, first);
    await bridge.manageSession('c2c', 'alice', 'configure', { prompt: 'alice-exclusive-role', model: 'fixture-model', effort: 'high' });
    await bridge.handleMessage(message('personal role'));
    assert.equal(bridge.status().sessions.find((item) => item.scope === 'group').prompt, null);
    assert.notEqual(bridge.status().sessions.find((item) => item.peerId === 'alice').threadId, first);
    first = bridge.status().sessions.find((item) => item.peerId === 'alice').threadId;
    await bridge.manageSession('group', 'team', 'configure', { prompt: 'group-exclusive-role' });
    await bridge.handleMessage(message('group role', 'group', 'team'));
    const groupThread = bridge.status().sessions.find((item) => item.scope === 'group').threadId;
    await bridge.handleMessage({ ...message('member A question', 'group', 'team', 'alice'), senderName: '同名成员' });
    await bridge.handleMessage({ ...message('member B question', 'group', 'team', 'bob'), senderName: '同名成员' });
    assert.equal(bridge.status().sessions.find((item) => item.scope === 'group').threadId, groupThread, 'group members share one AI context');
    assert.equal(qq.messages.at(-1).target.replyUserId, 'bob');
    const memberInputs = requireTrace(directory).filter((item) => item.method === 'turn/start' && item.params.threadId === groupThread);
    assert.ok(memberInputs.some((item) => item.params.input.some((input) => input.text?.includes('"senderId":"alice"') && input.text.includes('member A question'))));
    assert.ok(memberInputs.some((item) => item.params.input.some((input) => input.text?.includes('"senderId":"bob"') && input.text.includes('member B question'))));
    const longHistory = '完整群历史-' + '长消息内容'.repeat(80) + '-末尾线索';
    const passive = { ...message(longHistory, 'group', 'team', 'alice'), senderName: 'Alice', shouldAnswer: false };
    await bridge.handleMessage(passive); await bridge.handleMessage(passive);
    await bridge.handleMessage({ ...message('第二位成员补充资料', 'group', 'team', 'bob'), senderName: 'Bob', shouldAnswer: false });
    const repliesBeforeHistory = qq.messages.length;
    await bridge.handleMessage(message('回顾前面的完整信息', 'group', 'team', 'bob'));
    assert.equal(qq.messages.length, repliesBeforeHistory + 1, 'passive group context is recorded without triggering replies');
    const historyTurn = requireTrace(directory).filter(item => item.method === 'turn/start' && item.params.threadId === groupThread).at(-1);
    const recentGroup = groupContext(historyTurn).messages;
    assert.equal(recentGroup.filter(item => item.text === longHistory).length, 1, 'gateway redelivery does not duplicate group context');
    assert.equal(recentGroup.find(item => item.text === longHistory).senderId, 'alice');
    assert.ok(recentGroup.some(item => item.senderId === 'bob' && item.text === '第二位成员补充资料'));
    assert.ok(recentGroup.some(item => item.text.endsWith('-末尾线索')), 'messages longer than 200 characters keep their complete text');
    const passiveReplies = qq.messages.length;
    await bridge.handleMessage(passiveContextImage);
    assert.equal(qq.messages.length, passiveReplies, 'receiving an ordinary group attachment never starts a reply');
    await bridge.handleMessage({ ...message('<@bot> 早上好', 'group', 'team', 'bob'), botMention: '<@bot> ' });
    const greeting = requireTrace(directory).find(item => item.method === 'turn/start' && currentText(item).includes('早上好'));
    assert.ok(!greeting.params.input.some(input => input.type === 'localImage'));
    assert.doesNotMatch(currentText(greeting), /<@bot>/);
    assert.doesNotMatch(JSON.stringify(greeting.params.input), /末尾线索|第二位成员补充资料|qqbot_browser|本地路径：/);
    assert.equal(groupContext(greeting).messages.find(item => item.id === passiveContextImage.contextId).files[0].path, undefined);
    await bridge.handleMessage(message('帮我画一张新图', 'group', 'team', 'bob'));
    const newDrawing = requireTrace(directory).find(item => item.method === 'turn/start' && currentText(item).includes('帮我画一张新图'));
    assert.deepEqual(groupContext(newDrawing).messages, [], 'both sides of a delivered conversation already exist in the thread');
    assert.ok(!newDrawing.params.input.some(item => item.type === 'localImage'));
    await bridge.handleMessage(message('read ordinary previous image without quoting', 'group', 'team', 'bob'));
    const ordinaryTurn = requireTrace(directory).find(item => item.method === 'turn/start' && currentText(item).includes('read ordinary previous image'));
    const ordinaryFile = groupContext(ordinaryTurn).messages.find(item => item.id === passiveContextImage.contextId).files[0];
    assert.equal(await readFile(ordinaryFile.path, 'utf8'), 'ordinary context file');
    assert.ok(ordinaryTurn.params.input.some(item => item.type === 'localImage' && item.path === ordinaryFile.path), 'unquoted recent pictures reach model image input');
    assert.equal(contextDownloads, 1);
    await bridge.handleMessage(message('follow up on the same ordinary image', 'group', 'team', 'bob'));
    const repeatImage = requireTrace(directory).find(item => item.method === 'turn/start' && currentText(item).includes('follow up on the same ordinary image'));
    assert.ok(!repeatImage.params.input.some(item => item.type === 'localImage'), 'a historical image already submitted to this thread is not reattached');
    assert.equal(groupContext(repeatImage).messages.find(item => item.id === passiveContextImage.contextId).files[0].path, ordinaryFile.path);
    await bridge.handleMessage(passiveContextImage);
    assert.equal(contextDownloads, 1, 'gateway redelivery reuses the local ordinary attachment');
    await rm(ordinaryFile.path);
    await bridge.handleMessage(message('recover ordinary previous image', 'group', 'team', 'bob'));
    const recoveredTurn = requireTrace(directory).find(item => item.method === 'turn/start' && currentText(item).includes('recover ordinary previous image'));
    const recoveredFile = groupContext(recoveredTurn).messages.find(item => item.id === passiveContextImage.contextId).files[0];
    assert.notEqual(recoveredFile.path, ordinaryFile.path);
    assert.ok(recoveredTurn.params.input.some(item => item.type === 'localImage' && item.path === recoveredFile.path));
    assert.equal(await readFile(recoveredFile.path, 'utf8'), 'ordinary context file');
    assert.equal(contextDownloads, 2, 'a missing cached file is restored from its recorded QQ attachment');
    await bridge.handleMessage({ ...message('普通文档', 'group', 'team', 'alice'), attachments: [{ ...contextImage, content_type: 'text/plain', filename: 'context-note.txt', url: quoteBase + '/context-note.txt' }], shouldAnswer: false });
    await bridge.handleMessage(message('read previous ordinary document', 'group', 'team', 'bob'));
    const documentTurn = requireTrace(directory).find(item => item.method === 'turn/start' && currentText(item).includes('read previous ordinary document'));
    const documentFile = groupContext(documentTurn).messages.find(item => item.files?.some(file => file.name === 'context-note.txt')).files[0];
    assert.equal(await readFile(documentFile.path, 'utf8'), 'ordinary context file');
    assert.ok(!documentTurn.params.input.some(item => item.type === 'localImage'), 'a document does not silently select an older picture');
    const delayed = bridge.handleMessage({ ...message('正在接收的普通图片', 'group', 'team', 'alice'), attachments: [{ ...contextImage, filename: 'context-slow.png', url: quoteBase + '/context-slow.png' }], shouldAnswer: false });
    await waitFor(() => contextDownloadStarted);
    const followup = bridge.handleMessage(message('read image while its download is pending', 'group', 'team', 'bob'));
    assert.ok(!requireTrace(directory).some(item => item.method === 'turn/start' && currentText(item).includes('while its download is pending')));
    releaseContextDownload(); await Promise.all([delayed, followup]);
    const delayedTurn = requireTrace(directory).find(item => item.method === 'turn/start' && currentText(item).includes('while its download is pending'));
    assert.ok(delayedTurn.params.input.some(item => item.type === 'localImage' && item.path.includes('context-slow.png')));
    await bridge.handleMessage({ ...message('过期的普通附件', 'group', 'team', 'alice'), attachments: [{ ...contextImage, filename: 'context-expired.png', url: quoteBase + '/context-expired.png' }], shouldAnswer: false });
    await bridge.handleMessage(message('check unavailable ordinary attachment', 'group', 'team', 'bob'));
    const unavailableTurn = requireTrace(directory).find(item => item.method === 'turn/start' && currentText(item).includes('unavailable ordinary attachment'));
    const unavailableFile = groupContext(unavailableTurn).messages.find(item => item.files?.some(file => file.name === 'context-expired.png')).files[0];
    assert.equal(unavailableFile.path, undefined); assert.match(unavailableFile.unavailable, /410/);
    assert.ok(!unavailableTurn.params.input.some(item => item.type === 'localImage'), 'an expired latest picture is not replaced by an unrelated earlier image');
    await bridge.handleMessage({ ...message('current ordinary image', 'group', 'team'), attachments: [contextImage] });
    const currentImage = requireTrace(directory).find(item => item.method === 'turn/start' && currentText(item).includes('current ordinary image'));
    assert.equal(currentImage.params.input.filter(item => item.type === 'localImage').length, 1, 'current non-quoted images are sent as image inputs');
    config.media.enabled = false;
    await bridge.handleMessage(message('ordinary media disabled', 'group', 'team'));
    const disabledOrdinary = requireTrace(directory).find(item => item.method === 'turn/start' && currentText(item).includes('ordinary media disabled'));
    assert.ok(!disabledOrdinary.params.input.some(item => item.type === 'localImage'), 'disabled media is not reintroduced through group context');
    config.media.enabled = true;
    await bridge.handleMessage({ ...message(fullQuote, 'group', 'team', 'alice'), senderName: '原发言人', messageIndex: 'original-ref==', attachments: [quoteImage], shouldAnswer: false });
    await bridge.handleMessage({ ...message('read quoted context', 'group', 'team', 'bob'), reference: { key: 'original-ref==', text: fullQuote.slice(0, 80) } });
    const quoteTurn = requireTrace(directory).find(item => item.method === 'turn/start' && currentText(item).includes('read quoted context'));
    const quoted = referenceContext(quoteTurn);
    assert.equal(quoted.text, fullQuote); assert.equal(quoted.senderId, 'alice'); assert.equal(quoted.senderName, '原发言人');
    assert.equal(quoted.source, 'archive'); assert.equal(quoteDownloads, 1);
    assert.equal(quoteTurn.params.input.filter(item => item.type === 'localImage').length, 1, 'quoted images reach the actual model input');
    assert.equal(await readFile(quoted.files[0].path, 'utf8'), 'quoted-image-fixture');
    assert.equal(qq.messages.at(-1).target.replyUserId, 'bob', 'a quoted sender never replaces the current reply recipient');
    const botReply = qq.messages.at(-1);
    await bridge.handleMessage({ ...message('quote bot reply', 'group', 'team', 'alice'), reference: { key: botReply.receipt.ext_info.ref_idx } });
    const replyContext = referenceContext(requireTrace(directory).find(item => item.method === 'turn/start' && currentText(item).includes('quote bot reply')));
    assert.equal(replyContext.text, botReply.text); assert.equal(replyContext.isBot, true);
    await bridge.handleMessage({ ...message('quote private stream'), reference: { key: qq.streams[0].receipt.ext_info.ref_idx } });
    assert.equal(referenceContext(requireTrace(directory).find(item => item.method === 'turn/start' && currentText(item) === 'quote private stream')).text, 'Codex fixture reply: hello');
    await bridge.handleMessage({ ...message('isolated quoted lookup'), reference: { key: 'original-ref==' } });
    const isolated = referenceContext(requireTrace(directory).find(item => item.method === 'turn/start' && currentText(item) === 'isolated quoted lookup'));
    assert.equal(isolated.source, 'missing'); assert.equal(isolated.text, undefined, 'a reference key cannot read another conversation');
    await bridge.handleMessage({ ...message('same current and quoted image', 'group', 'team'), attachments: [quoteImage], reference: { key: 'original-ref==' } });
    const sameImage = requireTrace(directory).find(item => item.method === 'turn/start' && currentText(item).includes('same current and quoted image'));
    assert.equal(quoteDownloads, 2, 'the current attachment is downloaded once and reused for its quote');
    assert.equal(sameImage.params.input.filter(item => item.type === 'localImage').length, 1);
    const groupArchive = JSON.parse(await readFile(join(groupStorage.history, groupThread + '.json'), 'utf8'));
    const userFiles = text => groupArchive.messages.find(item => item.role === 'user' && item.text.startsWith(text)).files.map(file => file.path);
    assert.deepEqual(userFiles('read ordinary previous image without quoting'), []);
    assert.deepEqual(userFiles('read quoted context'), []);
    assert.deepEqual(userFiles('same current and quoted image'), [sameImage.params.input.find(item => item.type === 'localImage').path]);
    await bridge.handleMessage({ ...message('nested quoted context', 'group', 'team', 'bob'), reference: {
      key: 'forwarded-context', text: '转发的对话资料', references: [{ key: 'original-ref==', text: '较短预览' }, { key: '', text: '第二条转发消息', senderId: 'bob' }],
    } });
    const nested = referenceContext(requireTrace(directory).find(item => item.method === 'turn/start' && currentText(item).includes('nested quoted context')));
    assert.equal(nested.references[0].text, fullQuote); assert.equal(nested.references[1].senderId, 'bob');
    config.media.enabled = false;
    await bridge.handleMessage({ ...message('quoted media disabled', 'group', 'team'), reference: { key: 'original-ref==' } });
    const mediaDisabledTurn = requireTrace(directory).find(item => item.method === 'turn/start' && currentText(item).includes('quoted media disabled'));
    assert.ok(!mediaDisabledTurn.params.input.some(item => item.type === 'localImage'));
    assert.match(referenceContext(mediaDisabledTurn).note, /附件接收已关闭/);
    config.media.enabled = true;
    await bridge.handleMessage({ ...message('reference with expired attachment', 'group', 'team'), reference: {
      key: 'expired-ref', text: '引用正文仍然可读', attachments: [{ ...quoteImage, url: quoteBase + '/expired.png' }],
    } });
    const expired = referenceContext(requireTrace(directory).find(item => item.method === 'turn/start' && currentText(item).includes('reference with expired attachment')));
    assert.equal(expired.text, '引用正文仍然可读'); assert.match(expired.unavailable[0].reason, /410/);
    assert.equal(bridge.status().sessions.find(item => item.peerId === 'team').lastError, undefined, 'expired quoted media does not fail the current question');
    await bridge.handleMessage({ ...message('', 'group', 'team', 'bob'), envelope: '<from>\nuser: Bob\nscope: group(team)\n</from>', reference: { key: 'original-ref==' } });
    assert.ok(requireTrace(directory).some(item => item.method === 'turn/start' && currentText(item).includes('请查看引用消息。') && referenceContext(item).text === fullQuote), 'quote-only requests are not discarded');
    quoteMediaExpired = true;
    const beforeGeneratedFiles = qq.files.length;
    qq.fileDelayMs = 15;
    await bridge.handleMessage(message('send-generated-image encoded-name'));
    const generated = requireTrace(directory).find((item) => item.generatedImage)?.generatedImage;
    assert.equal(generated.delivery.success, true, 'the current thread generated-image folder is allowed by the actual dynamic tool');
    assert.equal(generated.repeated.success, true);
    assert.equal(generated.vision.success, true, 'image analysis resolves the same local file references as file delivery');
    assert.equal(generated.denied.success, false);
    assert.ok(warnings.some(text => text.includes('QQ tool failed: qqbot_send_file') && text.includes('文件不在工作目录')), 'failure logs preserve the actual dynamic-tool error');
    assert.equal(qq.files.length, beforeGeneratedFiles + 1, 'the dynamic tool, sandbox alias and final Markdown link deliver the same image once');
    const deliveredImage = qq.files.at(-1);
    assert.equal(deliveredImage.fileName, '中文100%.png', 'an encoded export keeps the requested display name');
    await bridge.handleMessage({ ...message('quote delivered bot image'), reference: { key: deliveredImage.receipt.ext_info.ref_idx } });
    const imageReplyTurn = requireTrace(directory).find(item => item.method === 'turn/start' && currentText(item) === 'quote delivered bot image');
    assert.equal(referenceContext(imageReplyTurn).isBot, true);
    assert.ok(imageReplyTurn.params.input.some(item => item.type === 'localImage' && item.path === deliveredImage.path), 'outgoing file receipts restore the original bot image');
    assert.equal(qq.messages.some(item => item.text.includes('工具执行失败：qqbot_send_file')), false, 'tool diagnostics obey the disabled QQ synchronization setting');
    await bridge.manageSession('c2c', 'alice', 'configure', { sandbox: 'read-only', approvalPolicy: 'never', networkAccess: 'disabled', webSearch: 'cached' });
    await bridge.handleMessage(message('permission settings'));
    const permissionResume = requireTrace(directory).filter(item => item.method === 'thread/resume').at(-1).params;
    assert.equal(permissionResume.sandbox, 'read-only'); assert.equal(permissionResume.approvalPolicy, 'never');
    assert.equal(permissionResume.config.web_search, 'cached'); assert.equal(permissionResume.config['sandbox_workspace_write.network_access'], false);
    assert.equal(bridge.status().sessions.find(item => item.scope === 'group').settings.sandbox, '');
    const approvalsBeforeFull = qq.messages.filter(item => item.text.includes('Codex 请求确认')).length;
    await bridge.manageSession('c2c', 'alice', 'configure', { sandbox: 'danger-full-access' });
    const fullRun = bridge.handleMessage(message('permission-policy-probe full'));
    await waitFor(() => bridge.broker.list().length || requireTrace(directory).some(item => item.permissionPolicyProbe));
    assert.equal(bridge.broker.list().length, 0, 'full access does not ask the QQ user for approval');
    await fullRun;
    const fullProbe = requireTrace(directory).filter(item => item.permissionPolicyProbe).at(-1).permissionPolicyProbe;
    assert.equal(fullProbe.command.decision, 'accept'); assert.equal(fullProbe.file.decision, 'accept');
    assert.equal(fullProbe.permissions.permissions.network.enabled, true); assert.equal(fullProbe.permissions.scope, 'session');
    const fullResume = requireTrace(directory).filter(item => item.method === 'thread/resume').at(-1).params;
    assert.equal(fullResume.sandbox, 'danger-full-access'); assert.equal(fullResume.approvalPolicy, 'never');
    assert.equal(fullResume.config['sandbox_workspace_write.network_access'], true);
    assert.equal(qq.messages.filter(item => item.text.includes('Codex 请求确认')).length, approvalsBeforeFull);
    const clarify = bridge.handleMessage(message('local-question'));
    await waitFor(() => bridge.broker.list().length === 1);
    bridge.submitLocal('c2c', 'alice', 'CSV'); await clarify;
    assert.ok(requireTrace(directory).some(item => item.localQuestion?.answers.choice.answers[0] === 'CSV'), 'full access retains ordinary clarification questions');
    await bridge.manageSession('c2c', 'alice', 'configure', { sandbox: 'read-only', approvalPolicy: 'never', networkAccess: 'disabled' });
    await bridge.handleMessage(message('permission-policy-probe restricted'));
    const restrictedProbe = requireTrace(directory).filter(item => item.permissionPolicyProbe).at(-1).permissionPolicyProbe;
    assert.equal(restrictedProbe.command.decision, 'decline'); assert.equal(restrictedProbe.file.decision, 'decline');
    assert.deepEqual(restrictedProbe.permissions.permissions, {}, 'never does not grant permissions outside a restricted sandbox');
    await bridge.manageSession('c2c', 'alice', 'configure', { sandbox: 'workspace-write', approvalPolicy: 'on-request', approvalsReviewer: 'auto_review', networkAccess: 'disabled' });
    await bridge.handleMessage(message('automatic reviewer settings'));
    assert.equal(requireTrace(directory).filter(item => item.method === 'thread/resume').at(-1).params.config.approvals_reviewer, 'auto_review');
    await bridge.manageSession('c2c', 'alice', 'configure', { sandbox: '', approvalPolicy: '', approvalsReviewer: '', networkAccess: '', webSearch: '' });
    qq.failNextMarkdown = true; const beforeFailure = qq.messages.length;
    await bridge.handleMessage(message('transport-failure', 'group', 'team'));
    assert.equal(qq.failedSends, 1); assert.equal(qq.messages.length, beforeFailure, 'delivery failure is not recursively sent to the unavailable QQ channel');
    assert.match(bridge.status().sessions.find(item => item.scope === 'group').lastError, /QQ 消息发送失败/);
    assert.equal(qq.files.at(-1).path, await realpath(generated.file));
    const privatePaths = bridge.status().sessions.find((item) => item.peerId === 'alice').storage;
    assert.ok(qq.files.at(-1).path.startsWith(privatePaths.files), 'generated images physically live in the conversation archive');
    const archived = JSON.parse(await readFile(join(privatePaths.history, first + '.json'), 'utf8'));
    assert.ok(archived.messages.some(item => item.files?.some(file => file.path === deliveredImage.path && file.name === deliveredImage.fileName)));
    assert.ok(archived.messages.some(item => item.text === 'personal role'));
    assert.ok((await readFile(join(privatePaths.history, first + '.md'), 'utf8')).includes('personal role'));
    assert.ok(!JSON.stringify(archived.messages).includes('[QQ Bot 本轮文件目录]'));
    const otherRoot = client.generatedImageDirectory(groupThread);
    await mkdir(otherRoot, { recursive: true }); const otherImage = join(otherRoot, 'other.png'); await writeFile(otherImage, 'unrelated group image');
    await assert.rejects(bridge.sendFile(message('').target, otherImage), /工作目录|其他 QQ 会话/, 'another conversation generated folder is not implicitly allowed even when archives are inside the workspace');
    const protocol = (await readFile(join(directory, 'protocol.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
    assert.ok(protocol.find((item) => item.launch).launch.includes('plugins.codex-qqbot@qqbot-local.enabled=false'));
    assert.ok(protocol.some((item) => item.question?.answers.choice.answers[0] === 'CSV'));
    assert.ok(protocol.some((item) => Number.isInteger(item.clock?.currentTimeAt)));
    assert.ok(protocol.some((item) => item.vision?.success && item.vision.contentItems[0].text.includes('vision-fixture')));
    const starts = protocol.filter((item) => ['thread/start', 'thread/resume'].includes(item.method));
    const personal = starts.find((item) => item.params.developerInstructions.includes('alice-exclusive-role'));
    const group = starts.find((item) => item.params.developerInstructions.includes('group-exclusive-role'));
    assert.ok(personal && group);
    assert.doesNotMatch(personal.params.developerInstructions, /default-private-role|group-exclusive-role/);
    assert.doesNotMatch(group.params.developerInstructions, /default-group-role|alice-exclusive-role/);
    for (const { params } of starts) {
      assert.match(params.baseInstructions, /You are QQ Bot/);
      assert.equal(params.config.project_doc_max_bytes, 0);
      assert.equal(params.config['memories.use_memories'], false);
      assert.equal(params.config.personality, 'none');
      assert.equal(params.config.developer_instructions, params.developerInstructions);
      if (params.sandbox === 'workspace-write') assert.ok(params.config['sandbox_workspace_write.writable_roots'].some(root => root.includes('files')), 'the conversation output folder is writable without changing the task workspace');
    }
    const beforeExternalFiles = qq.files.length;
    await bridge.handleMessage(message('send-external-file restricted'));
    assert.equal(requireTrace(directory).filter(item => item.externalFile).at(-1).externalFile.delivery.success, false, 'restricted sessions cannot import files outside their send roots');
    assert.equal(qq.files.length, beforeExternalFiles);
    await bridge.manageSession('c2c', 'alice', 'configure', { sandbox: 'danger-full-access' });
    await bridge.handleMessage(message('send-external-file full'));
    const external = requireTrace(directory).filter(item => item.externalFile).at(-1).externalFile;
    assert.equal(external.delivery.success, true); assert.equal(external.repeated.success, true);
    assert.equal(qq.files.length, beforeExternalFiles + 1, 'the staged file, URL alias and final link are delivered once');
    const imported = qq.files.at(-1);
    assert.equal(imported.fileName, 'external-song.mp3');
    assert.equal(imported.sendAs, 'file', 'the dynamic file-mode option reaches the transport');
    assert.ok(imported.path.startsWith(privatePaths.files));
    assert.notEqual(imported.path, external.file);
    assert.equal(await readFile(imported.path, 'utf8'), await readFile(external.file, 'utf8'));
    const fileStore = new ConfigStore(directory); fileStore.update(config);
    const fileViewer = new BotController(fileStore, quiet); fileViewer.bridge = bridge;
    const importedHistory = await fileViewer.conversation('c2c', 'alice');
    assert.ok(importedHistory.messages.flatMap(item => item.files || []).some(file => file.path === imported.path && !file.image), 'history records the staged file path rather than its external source');
    assert.equal(config.sendFile.restrictPaths, true, 'full access does not disable the send-root setting');
    await bridge.handleMessage(message('send-external-file voice'));
    assert.equal(qq.files.length, beforeExternalFiles + 2, 'a final link does not resend an explicitly delivered voice message as a file');
    assert.equal(qq.files.at(-1).sendAs, 'voice');
    await assert.rejects(bridge.sendFile(message('').target, otherImage), /其他 QQ 会话/, 'full access still isolates other conversations');
    await bridge.manageSession('c2c', 'alice', 'configure', { sandbox: '', approvalPolicy: '', approvalsReviewer: '', networkAccess: '' });
    const beforeFileImage = qq.files.length;
    const fileImageRun = bridge.handleMessage(message('send-generated-image file hold-file-card'));
    await waitFor(() => bridge.broker.list().some(item => item.text.includes('确认文件卡片')));
    assert.equal(qq.files.length, beforeFileImage + 1, 'parallel aliases and the final link deliver one original image file');
    assert.equal(qq.files.at(-1).sendAs, 'file');
    const imageHistory = await fileViewer.conversation('c2c', 'alice');
    assert.ok(imageHistory.activeTurnId, 'the attachment is checked while its turn is still active');
    assert.equal(imageHistory.messages.flatMap(item => item.files || []).filter(file => file.name === 'fixture100%.png').at(-1).image, false, 'an image sent as a file stays a file card during live updates');
    bridge.submitLocal('c2c', 'alice', '继续'); await fileImageRun;
    config.sendFile.maxFiles = 1;
    const beforeParallel = qq.files.length;
    await bridge.handleMessage(message('send-parallel-files'));
    const parallel = requireTrace(directory).find(item => item.parallelFiles).parallelFiles;
    assert.equal(parallel[0].success, true); assert.equal(parallel[1].success, true);
    assert.equal(parallel[2].success, false); assert.match(parallel[2].contentItems[0].text, /数量上限/);
    assert.equal(qq.files.length, beforeParallel + 1, 'parallel distinct files cannot exceed the per-turn quota');
    config.sendFile.maxFiles = 4; qq.fileDelayMs = 0;
    const hanging = bridge.handleMessage(message('hang'));
    await waitFor(() => bridge.status().sessions.find((item) => item.threadId === first)?.busy);
    await bridge.manageSession('c2c', 'alice', 'rename', { name: '我的工作助手' });
    assert.equal(bridge.status().sessions.find((item) => item.threadId === first).name, '我的工作助手');
    assert.equal(bridge.status().sessions.find((item) => item.threadId === first).busy, true, 'rename does not interrupt an active task');
    await assert.rejects(bridge.manageSession('c2c', 'alice', 'configure', { prompt: 'must-not-save' }), /等待/);
    await bridge.handleMessage(message('/stop'));
    await hanging;
    assert.equal(bridge.status().sessions.find((item) => item.threadId === first).busy, false);
    const interruptedHistory = await fileViewer.conversation('c2c', 'alice');
    const interruptedTurn = interruptedHistory.messages.findLast(item => item.role === 'user' && item.text === 'hang').turnId;
    assert.ok(interruptedHistory.activities.some(item => item.turnId === interruptedTurn && item.status === 'interrupted' && item.label === '本轮已中止'));
    await bridge.handleMessage(message('/model fixture-model'));
    await bridge.handleMessage(message('/effort high'));
    await bridge.handleMessage(message('/compact'));
    assert.ok(qq.messages.some((item) => item.text === '会话压缩完成。'));
    await bridge.handleMessage(message('/preset coding'));
    await bridge.handleMessage(message('/new'));
    await bridge.handleMessage(message('preset task'));
    const updated = (await readFile(join(directory, 'protocol.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
    assert.ok(updated.some((item) => item.method === 'thread/start' && item.params.developerInstructions.includes('alice-exclusive-role') && !item.params.developerInstructions.includes('preset-fixture-prompt')));
    assert.ok(updated.some((item) => item.method === 'turn/start' && item.params.input.some((input) => input.type === 'skill' && input.name === 'fixture-skill')));
    await bridge.manageSession('c2c', 'alice', 'configure', { prompt: null });
    await bridge.handleMessage(message('default role'));
    assert.ok(requireTrace(directory).some((item) => item.method === 'thread/start' && item.params.developerInstructions.includes('preset-fixture-prompt') && item.params.developerInstructions.includes('default-private-role')));
    await bridge.manageSession('c2c', 'alice', 'configure', { prompt: 'alice-exclusive-role' });
    await bridge.handleMessage(message('restore private role'));
    const viewerStore = new ConfigStore(directory); viewerStore.update(config);
    const viewer = new BotController(viewerStore, quiet); viewer.bridge = bridge;
    const preview = bridge.handleMessage(message('reasoning-ui-probe'));
    await waitFor(() => bridge.broker.list().some(item => item.text.includes('公开摘要预览')));
    const live = await viewer.conversation('c2c', 'alice');
    const liveReasoning = live.activities.find(item => item.kind === 'reasoning');
    const pollHistory = () => viewer.invoke('session', { action: 'history', scope: 'c2c', target_id: 'alice', knownActiveTurnId: live.activeTurnId });
    const update = await pollHistory();
    assert.equal(update.partial, true);
    assert.deepEqual(update.turnIds, [live.activeTurnId]);
    assert.deepEqual(update.activities.find(item => item.id === liveReasoning.id), liveReasoning);
    assert.equal(requireTrace(directory).filter(item => item.method === 'thread/turns/list').at(-1).params.limit, 1);
    assert.equal(liveReasoning.detail, '**整理需求**\n\n先检查会话输入。\n\n**核对进度**\n\n保留公开摘要与执行顺序。');
    assert.equal(liveReasoning.status, 'running');
    const comment = live.messages.find(item => item.phase === 'commentary' && item.text.includes('已确认需求'));
    const command = live.activities.find(item => item.id.startsWith('stream-command-'));
    assert.equal(command.detail, 'Get-Date\nfixture working\n', 'command output is available before the tool completes');
    assert.equal(live.activities.find(item => item.kind === 'plan').detail, '1. 核对摘要\n2. 整理结果');
    assert.ok(liveReasoning.order < comment.order && comment.order < command.order, 'live activity and progress retain native item order');
    assert.doesNotMatch(JSON.stringify(live), /must-not-display/, 'raw reasoning and stale-turn deltas are excluded from the conversation API');
    assert.equal(requireTrace(directory).filter(item => item.method === 'turn/start').at(-1).params.summary, 'auto');
    bridge.submitLocal('c2c', 'alice', '继续'); await preview;
    const completed = await pollHistory();
    assert.ok(!completed.partial);
    assert.equal(requireTrace(directory).filter(item => item.method === 'thread/turns/list').at(-1).params.limit, 30);
    const summary = completed.activities.find(item => item.id === liveReasoning.id);
    assert.equal(summary.status, 'completed');
    assert.equal(summary.detail, '**核对完成**\n\n已检查会话输入，确认执行结果。\n\n**整理结果**\n\n将公开摘要与最终答复分开显示。', 'completed summary replaces streamed partial text without duplication');
    assert.equal(completed.activities.find(item => item.id === command.id).detail, 'Get-Date\nfixture working\nfixture done\n');
    assert.doesNotMatch(JSON.stringify(completed), /must-not-display/);
    assert.ok(qq.messages.every(item => !item.text.includes('核对完成')) && qq.streams.every(item => item.updates.every(text => !text.includes('核对完成'))), 'reasoning summaries remain in the local UI rather than becoming QQ replies');
    const beforeIdentity = requireTrace(directory).filter(item => item.method === 'turn/start').length;
    const identityThreads = bridge.status().sessions.map(session => session.threadId);
    await bridge.handleMessage(message('/bot-me', 'group', 'team', 'bob'));
    assert.equal(qq.messages.at(-1).text, '你的 OpenID：bob\n本群 OpenID：team');
    await bridge.handleMessage(message('/bot-me'));
    assert.equal(qq.messages.at(-1).text, '你的 OpenID：alice');
    const beforeDenied = qq.messages.length;
    for (const command of ['/model fixture-model', '/preset coding', '/bot-me']) await bridge.handleMessage(message(command, 'group', 'team', 'mallory'));
    assert.equal(qq.messages.length, beforeDenied, 'identity and administrative commands retain the configured whitelist gate');
    assert.equal(requireTrace(directory).filter(item => item.method === 'turn/start').length, beforeIdentity, 'identity queries do not consume an AI turn');
    assert.deepEqual(bridge.status().sessions.map(session => session.threadId), identityThreads);
  } finally { await bridge.close(); }
  const oldSessions = JSON.parse(await readFile(join(directory, 'sessions.json'), 'utf8'));
  oldSessions['fixture-app:group:history-team'] = { ...oldSessions['fixture-app:group:team'], threadId: 'existing-group-thread' };
  await writeFile(join(directory, 'sessions.json'), JSON.stringify(oldSessions));
  const oldHistory = JSON.parse(await readFile(join(directory, 'thread-history.json'), 'utf8'));
  const seedText = '旧群聊完整资料-' + '历史正文'.repeat(80) + '-旧资料末尾';
  const originalGroupInput = currentText(requireTrace(directory).find(item => item.method === 'turn/start' && currentText(item).includes('member A question')));
  oldHistory['existing-group-thread'] = [{ id: 'existing-group-turn', status: 'completed', items: [
    { id: 'existing-group-user', type: 'userMessage', content: [{ type: 'text', text: originalGroupInput.replace('member A question', seedText) }] },
    { id: 'existing-group-answer', type: 'agentMessage', phase: 'final_answer', text: '旧群聊中的机器人答复' },
  ] }];
  await writeFile(join(directory, 'thread-history.json'), JSON.stringify(oldHistory));
  config.access.groupAllow.push('history-team');
  const second = new QQBridge(config, directory, new FakeQQ(), new CodexClient(config, quiet), quiet);
  await second.start();
  try {
    await second.handleMessage(message('continue existing group', 'group', 'history-team'));
    const backfilled = groupContext(requireTrace(directory).filter(item => item.method === 'turn/start' && currentText(item).includes('continue existing group')).at(-1));
    assert.ok(backfilled.messages.some(item => item.text === seedText && item.senderId === 'alice'), 'existing native group history is backfilled with complete text and sender identity');
    assert.ok(backfilled.messages.some(item => item.role === 'assistant' && item.text === '旧群聊中的机器人答复'));
    assert.equal(second.status().sessions.find(item => item.peerId === 'history-team').threadId, 'existing-group-thread', 'backfill preserves the existing AI thread');
    await second.handleMessage(message('restart group recall', 'group', 'team', 'bob'));
    const resumedGroup = groupContext(requireTrace(directory).filter(item => item.method === 'turn/start' && currentText(item).includes('restart group recall')).at(-1));
    assert.ok(resumedGroup.messages.some(item => item.text.includes('reference with expired attachment')), 'group context survives a background restart');
    const beforeRestartQuote = quoteDownloads;
    await second.handleMessage({ ...message('quote after restart', 'group', 'team', 'bob'), reference: { key: 'original-ref==' } });
    const restoredQuote = referenceContext(requireTrace(directory).find(item => item.method === 'turn/start' && currentText(item).includes('quote after restart')));
    assert.equal(restoredQuote.text, fullQuote); assert.equal(restoredQuote.source, 'archive');
    assert.equal(restoredQuote.files.length, 1); assert.equal(quoteDownloads, beforeRestartQuote, 'persisted files survive expired remote URLs');
    await appendFile(join(second.storage.paths(message('', 'group', 'team').target).directory, 'group-messages.jsonl'), JSON.stringify({
      type: 'message', id: 'qq:legacy-quote-id', role: 'user', senderId: 'alice', senderName: 'Alice', text: '旧群存档里的引用原文',
    }) + '\n');
    await second.handleMessage({ ...message('quote legacy archive', 'group', 'team'), reference: { key: 'legacy-quote-id' } });
    const legacyQuote = referenceContext(requireTrace(directory).find(item => item.method === 'turn/start' && currentText(item).includes('quote legacy archive')));
    assert.equal(legacyQuote.text, '旧群存档里的引用原文'); assert.equal(legacyQuote.senderId, 'alice');
    contextMediaExpired = true;
    const beforeOrdinaryRedelivery = contextDownloads;
    await second.handleMessage(passiveContextImage);
    await second.handleMessage(message('ordinary media after restart', 'group', 'team', 'bob'));
    const restartMedia = requireTrace(directory).find(item => item.method === 'turn/start' && currentText(item).includes('ordinary media after restart'));
    assert.ok(restartMedia);
    const restartState = JSON.parse(await readFile(join(second.storage.paths(passiveContextImage.target).directory, 'context.json'), 'utf8'));
    const restartFile = restartState.entries.find(item => item.id === passiveContextImage.contextId).files[0];
    assert.equal(await readFile(restartFile.path, 'utf8'), 'ordinary context file');
    assert.equal(contextDownloads, beforeOrdinaryRedelivery, 'a restarted process retains cached files when the ordinary message is redelivered with an expired URL');
    await second.handleMessage(message('resume'));
    assert.equal(second.status().sessions.find((item) => item.peerId === 'alice').name, '我的工作助手', 'the name survives service restart and new contexts');
    assert.equal(second.status().sessions.find((item) => item.peerId === 'alice').storage.directory, join(directory, 'storage', 'bot-fixture-app', 'private', 'peer-alice'), 'renaming and resetting context keep the storage directory');
    assert.equal(second.status().sessions.find((item) => item.peerId === 'alice').prompt, 'alice-exclusive-role');
    assert.equal(second.status().sessions[0].threadId, JSON.parse(await readFile(join(directory, 'sessions.json'), 'utf8'))['fixture-app:c2c:alice'].threadId);
    const protocol = (await readFile(join(directory, 'protocol.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
    assert.ok(protocol.some((item) => item.method === 'thread/resume'));
    assert.ok(protocol.some((item) => item.method === 'turn/start' && item.params.effort === 'high'));
    const privateResume = protocol.filter(item => item.method === 'turn/start' && currentText(item) === 'resume').at(-1);
    assert.ok(!privateResume.params.input.some(input => input.text?.startsWith('[QQ Bot 群聊上下文：')), 'private chats never receive group context');
    await second.handleMessage(message('/new', 'group', 'team'));
    await second.handleMessage(message('fresh group context', 'group', 'team'));
    const resetGroup = groupContext(requireTrace(directory).filter(item => item.method === 'turn/start' && currentText(item).includes('fresh group context')).at(-1));
    assert.deepEqual(resetGroup.messages, [], 'an explicit group reset does not silently restore old context');
  } finally { await second.close(); }
  const cancel = new AbortController();
  const analysis = describeImage(config, quiet, join(directory, 'report.png'), 'hang', cancel.signal);
  const rejected = assert.rejects(analysis, /取消|exited|退出|Server/);
  await waitFor(() => {
    try { return requireTrace(directory).some((item) => item.method === 'turn/start' && item.params.input?.some((input) => input.text === 'hang') && item.params.input.some((input) => input.type === 'localImage')); }
    catch { return false; }
  });
  cancel.abort(); await rejected;
});

test('Desktop relay follows only the marked QQ turn after an ambiguous submission', async () => {
  const { relayDesktopTurn } = await import('../dist/index.js');
  let sends = 0, marker;
  const thread = { id: 'chat', kind: 'codex', hostId: 'local', status: { type: 'idle' } };
  const app = { async call(method, params) {
    if (method === 'send_message_to_thread') {
      sends++;
      marker = params.prompt;
      assert.ok(marker.startsWith('question\n\n[QQ 消息 · '));
      assert.doesNotMatch(marker, /[a-f0-9]{8}-[a-f0-9-]{27}|\[QQ Bot · /i);
      assert.equal(params.threadId, thread.id);
      throw new Error('lost response');
    }
    const manual = { id: 'manual', status: 'completed', items: [
      { type: 'userMessage', content: [{ type: 'text', text: 'question' }] },
      { type: 'agentMessage', id: 'private', text: 'manual desktop text' }] };
    return { thread, turns: marker ? [manual, { id: 'matched', status: 'completed', items: [
      { type: 'userMessage', content: [{ type: 'text', text: marker }] },
      { type: 'agentMessage', id: 'answer', phase: 'final_answer', text: 'QQ response' },
    ] }] : [{ id: 'baseline', status: 'completed', items: [] }] };
  }};
  const events = [];
  await relayDesktopTurn(app, { threadId: 'origin', turnId: 'trusted' }, { call: async () => ({ data: [] }) },
    thread.id, [{ type: 'text', text: 'question' }], new AbortController().signal, event => events.push(event), () => {});
  assert.equal(sends, 1);
  assert.deepEqual(events.map(e => e.method), ['turn/started', 'item/completed', 'turn/completed']);
  assert.equal(events[1].params.item.text, 'QQ response');
  assert.doesNotMatch(JSON.stringify(events), /manual desktop text/);
});

test('Desktop relay identifies a scoped Codex delegation receipt without forwarding unrelated output', async () => {
  const { relayDesktopTurn } = await import('../dist/index.js');
  let sends = 0, reads = 0, marker;
  const thread = { id: 'chat', kind: 'codex', hostId: 'local', status: { type: 'idle' } };
  const app = { async call(method, params) {
    if (method === 'send_message_to_thread') {
      sends++;
      marker = params.prompt;
      return {};
    }
    if (params.includeOutputs) { reads++; assert.ok(params.maxOutputCharsPerItem <= 256); }
    const receipt = (id, source, tag) => ({ id, status: 'completed', items: [
      { type: 'functionCallOutput', id: 'call-' + id, name: 'send_message_to_thread', namespace: 'codex_app',
        ...params.includeOutputs && { output: { text: '<codex_delegation>\n  <source_thread_id>' + source +
          '</source_thread_id>\n  <input>' + tag + '\nprivate prompt', truncated: true } } },
      { type: 'agentMessage', id: 'response-' + id, phase: 'final_answer', text: id },
    ] });
    return { thread, turns: marker ? [receipt('wrong origin', 'manual', marker),
      receipt('old receipt', 'origin', marker.replace(/\d{4}-\d{2}-\d{2}/, '2000-01-02')),
      receipt('answer', 'origin', marker)] : [{ id: 'baseline', status: 'completed', items: [] }] };
  }};
  const events = [];
  await relayDesktopTurn(app, { threadId: 'origin', turnId: 'trusted' }, { call: async () => ({ data: [] }) },
    thread.id, [{ type: 'text', text: 'question' }], AbortSignal.timeout(3000), event => events.push(event), () => {});
  assert.equal(sends, 1);
  assert.equal(reads, 1);
  assert.equal(events[1].params.item.text, 'answer');
  assert.doesNotMatch(JSON.stringify(events), /wrong origin|old receipt|private prompt/);
});

test('Quoted QQ mentions survive XML-escaped desktop previews and native history without confusing literal entities', async () => {
  const { relayDesktopTurn } = await import('../dist/index.js');
  const thread = { id: 'group', kind: 'codex', hostId: 'local', status: { type: 'idle' } };
  const question = '<@group-bot> A & B < C > D\n' + '<&>'.repeat(40) + ' &lt; "测试"';
  const xml = text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
  for (const offline of [false, true]) {
    let submitted, sends = 0, previewReads = 0, nativeReads = 0;
    const rows = (limit, full) => {
      const turn = (id, origin, input) => {
        const raw = '<codex_delegation>\n  <source_thread_id>' + origin + '</source_thread_id>\n  <input>' +
          xml(input) + '</input>\n</codex_delegation>';
        const output = full ? raw : limit ? { text: raw.slice(0, limit), truncated: limit < raw.length } : undefined;
        return { id, status: 'completed', items: [
          { type: 'functionCallOutput', namespace: 'codex_app', name: 'send_message_to_thread', id: id + '-input', output },
          { type: 'agentMessage', phase: 'final_answer', id: id + '-reply', text: id },
        ] };
      };
      return [turn('unrelated', 'manual', submitted), turn('literal', 'origin', submitted.replace('&lt;', '<')),
        turn('correct', 'origin', submitted)];
    };
    const events = [];
    const app = { async call(method, params) {
      if (method === 'send_message_to_thread') { submitted = params.prompt; sends++; return {}; }
      if (!submitted) return { thread, turns: [{ id: 'baseline', status: 'completed', items: [] }] };
      if (offline) throw new Error('socket closed');
      if (params.includeOutputs) previewReads++;
      return { thread, turns: rows(params.includeOutputs ? params.maxOutputCharsPerItem : 0, false) };
    } };
    const native = { async call() { nativeReads++; return { data: offline ? rows(0, true) : [] }; } };
    await relayDesktopTurn(app, { threadId: 'origin', turnId: 'trusted' }, native, thread.id,
      [{ type: 'text', text: question }], AbortSignal.timeout(3000), e => events.push(e), () => {});
    assert.equal(sends, 1);
    assert.equal(previewReads, offline ? 0 : 1);
    assert.equal(nativeReads, 1);
    assert.equal(events[0].params.turn.id, 'correct');
    assert.deepEqual(events.filter(e => e.method === 'item/completed').map(e => e.params.item.text), ['correct']);
  }
});

test('Desktop relay checks older items and recovers a full native answer after a desktop outage without resubmitting', async () => {
  const { relayDesktopTurn } = await import('../dist/index.js');
  for (const offline of [false, true]) {
    const thread = { id: 'desktop', hostId: 'local', kind: 'codex', status: { type: 'idle' } };
    const events = [];
    let marker, sends = 0, reads = 0;
    const receipt = (tag, source = 'origin') => ({ id: 'call', type: 'functionCallOutput', name: 'send_message_to_thread',
      namespace: 'codex_app', output: '<codex_delegation>\n  <source_thread_id>' + source + '</source_thread_id>\n  <input>' + tag + '\n\ntext</input>\n</codex_delegation>' });
    const answer = { type: 'agentMessage', id: 'answer', phase: 'final_answer', text: 'exact response' };
    const app = { async call(method, params) {
      if (method === 'send_message_to_thread') {
        sends++; marker = params.prompt;
        if (offline) throw new Error('pipe closed after accepting the message');
        return {};
      }
      if (!marker) return { thread, turns: [{ id: 'before', status: 'completed', items: [] }] };
      if (offline) throw new Error('desktop disconnected');
      if (params.itemCursor) {
        reads++;
        const first = receipt(marker);
        if (!params.includeOutputs) delete first.output;
        return params.itemCursor === 'middle'
          ? { threadId: thread.id, turnId: 'matched', items: [{ type: 'reasoning' }], nextItemCursor: 'earliest' }
          : { threadId: thread.id, turnId: 'matched', items: [{ type: 'contextCompaction' }, first] };
      }
      if (params.turnLimit > 1) throw new Error('Thread history exceeds the read size limit.');
      return { thread, turns: [{ id: 'matched', status: 'completed', items: [answer], nextItemCursor: 'middle' }] };
    }};
    const native = { async call(method) {
      assert.equal(method, 'thread/turns/list');
      return { data: offline ? [
        { id: 'manual', status: 'completed', items: [receipt(marker, 'someone-else'), { ...answer, text: 'wrong answer' }] },
        { id: 'matched', status: 'completed', items: [receipt(marker), answer] },
      ] : [] };
    }};
    await relayDesktopTurn(app, { threadId: 'origin', turnId: 'trusted' }, native, thread.id, [{ type: 'text', text: 'question' }],
      AbortSignal.timeout(3000), event => events.push(event), () => {});
    assert.equal(sends, 1);
    if (!offline) assert.ok(reads >= 3);
    assert.deepEqual(events.filter(e => e.method === 'item/completed').map(e => e.params.item.text), ['exact response']);
    assert.equal(events.at(-1).params.turn.id, 'matched');
    assert.doesNotMatch(JSON.stringify(events), /wrong answer/);
  }
});

test('A desktop writer and direct QQ turns share incremental context, attachment receipts and actual rollout usage', { timeout: 20000 }, async () => {
  const directory = await temp(), qq = new FakeQQ();
  const config = configSchema.parse({ appId: 'shared', cwd: directory, codexCommand: fixture, codexArgs: [directory],
    nativeConversations: true, sandbox: 'danger-full-access', approvalPolicy: 'never', streaming: false, showToolResults: true,
    access: { groupMode: 'open', c2cAllow: ['alice'], permissionMode: 'open' }, model: 'fixture-model', effort: 'medium', historyLimit: 4 });
  const group = text => message(text, 'group', 'shared-team', 'alice');
  const open = () => new QQBridge(config, directory, qq, new CodexClient(config, quiet), quiet);
  const turns = () => requireTrace(directory).filter(row => row.method === 'turn/start');
  await writeFile(join(directory, 'native-fixture'), '');
  let bridge = open();
  const current = () => bridge.status().sessions[0];
  await bridge.start();
  try {
    await bridge.handleMessage(group('起始问题'));
    const { threadId, storage } = current();
    const path = join(process.env.CODEX_HOME, 'sessions', threadId + '.jsonl');
    const stats = (used, offset = 0) => JSON.stringify({ type: 'event_msg', timestamp: new Date(Date.now() + offset).toISOString(),
      payload: { type: 'token_count', info: { last_token_usage: { total_tokens: used }, model_context_window: 258400 } } }) + '\n';
    await mkdir(storage.attachments, { recursive: true });
    const file = join(storage.attachments, '原图.png');
    await writeFile(file, 'image fixture');
    const passive = { ...group('只补充一次的摄影方案'), shouldAnswer: false };
    await bridge.handleMessage(passive);
    bridge.groupContext.attach(passive.target, passive.contextId, [{ path: file, name: '原图.png', contentType: 'image/png' }]);
    const writerLock = join(directory, 'desktop-writer');
    await writeFile(writerLock, '');
    let dispatch, received, sends = 0;
    const thread = { id: threadId, kind: 'codex', hostId: 'local', status: { type: 'idle' } };
    bridge.sidebar.writer = async () => ({ caller: { threadId: 'origin', turnId: 'trusted' }, app: {
      close() {}, async call(method, args) {
        if (method === 'send_message_to_thread') {
          dispatch = args; sends++;
          received = { id: 'matched', status: 'completed', items: [
            { type: 'functionCallOutput', id: 'receipt', namespace: 'codex_app', name: method,
              output: '<codex_delegation>\n<source_thread_id>origin</source_thread_id>\n<input>' +
                args.prompt.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;') + '</input>\n</codex_delegation>' },
            { type: 'contextCompaction', id: 'compact', status: 'completed' },
            { type: 'commandExecution', id: 'cmd', status: 'completed', command: 'private command', aggregatedOutput: 'private data' },
            { type: 'agentMessage', id: 'final', phase: 'final_answer', text: '照片已分析' },
          ] };
          await writeFile(join(directory, 'desktop-turn.json'), JSON.stringify({ threadId, turn: received }));
          await appendFile(path, JSON.stringify({ type: 'compacted' }) + '\n' + stats(112934) +
            JSON.stringify({ type: 'response_item', payload: { data: 'x'.repeat(340000) } }) + '\n');
          return { accepted: true };
        }
        return { thread, turns: received ? [received] : [{ id: 'before', status: 'completed', items: [] }] };
      },
    } });
    const question = '刚才那张照片怎么样？\n请点评构图 <A & B> 与字面量 &lt;';
    await bridge.handleMessage({ ...group('<@bot> ' + question), botMention: '<@bot> ', senderName: '小白' });
    assert.equal(current().lastError, undefined);
    assert.equal(sends, 1);
    assert.equal(dispatch.model, 'fixture-model'); assert.equal(dispatch.thinking, 'medium');
    assert.equal(dispatch.prompt.split('\n\n')[0], question);
    assert.ok(dispatch.prompt.includes('QQ 图片，请查看本机原图：' + file));
    assert.ok(dispatch.prompt.includes(passive.text)); assert.ok(!dispatch.prompt.includes('起始问题'));
    assert.doesNotMatch(dispatch.prompt, /\[QQ Bot · |currentMessageId/);
    assert.equal(qq.messages.filter(m => m.text === '照片已分析').length, 1);
    assert.ok(!qq.messages.some(m => /private command|private data/.test(m.text)));
    assert.equal(current().contextUsage.usedTokens, 112934);
    assert.ok(!current().contextUsage.stale);
    assert.equal(current().contextOperation.status, 'completed');
    const archived = JSON.parse(await readFile(bridge.storage.historyFile(group('').target, threadId), 'utf8')).messages;
    const entry = archived.find(row => row.id === 'receipt');
    assert.equal(entry.text, question); assert.equal(entry.authorName, '小白'); assert.equal(entry.authorId, 'alice');
    assert.equal(entry.files.length, 0);
    await rm(writerLock);
    await bridge.handleMessage(group('再看刚才那张照片'));
    assert.ok(!turns().at(-1).params.input.some(p => p.type === 'localImage'), 'the desktop already received this picture');
    assert.equal(groupContext(turns().at(-1)).messages.at(-1).files[0].path, file);
    const snapshot = { phase: 'idle', assigned: true, updated: 1 };
    bridge.sidebar.snapshot = async () => ({ project: 'project', sessions: new Map([[threadId, snapshot]]) });
    await appendFile(path, stats(22222, 1000) + '{"type":"compacted"}\n');
    await bridge.refreshDesktop(true);
    assert.equal(current().contextUsage.stale, true);
    await appendFile(path, stats(33333, 2000));
    await bridge.refreshDesktop(true);
    assert.equal(current().contextUsage.stale, true, 'idle refreshes do not re-open unchanged histories');
    snapshot.updated++;
    await bridge.refreshDesktop(true);
    assert.equal(current().contextUsage.usedTokens, 33333);
    assert.ok(!current().contextUsage.stale);
    await bridge.handleMessage(group('/bot-status'));
    assert.match(qq.messages.at(-1).text, /33333 \/ 258400 Tokens/);
    await bridge.close();
    await appendFile(path, stats(44444, 3000));
    bridge = open(); await bridge.start();
    assert.equal(current().contextUsage.usedTokens, 44444, 'startup replaces the persisted pre-desktop measurement');
    await bridge.handleMessage(group('早安'));
    assert.ok(!JSON.stringify(turns().at(-1).params.input).includes(passive.text));
    assert.ok(!JSON.stringify(turns().at(-1).params.input).includes('照片已分析'));
    await bridge.handleMessage(group('回顾之前的“摄影方案”'));
    assert.ok(groupContext(turns().at(-1)).messages.some(item => item.id === passive.contextId));
    const overflow = { ...group('原文开始' + '长内容'.repeat(4000) + '原文末尾'), shouldAnswer: false };
    await bridge.handleMessage(overflow);
    await appendFile(path, stats(250000, 4000));
    bridge.sidebar.snapshot = async () => ({ project: 'project', sessions: new Map([[threadId, { ...snapshot, updated: 3 }]]) });
    await bridge.refreshDesktop(true);
    const quoteText = '精确引用'.repeat(800);
    await bridge.handleMessage({ ...group('提取这段话'), reference: { key: 'exact', text: quoteText } });
    const bounded = groupContext(turns().at(-1)).messages;
    assert.ok(JSON.stringify(bounded).length <= 2000);
    assert.match(bounded.find(m => m.id === overflow.contextId).text, /^原文开始[\s\S]+完整内容见本群存档[\s\S]+原文末尾$/);
    assert.equal(referenceContext(turns().at(-1)).text, quoteText);
    const records = (await readFile(join(storage.directory, 'group-messages.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
    assert.equal(records.find(m => m.id === overflow.contextId).text, overflow.text);
    await bridge.handleMessage(group('/new'));
    await bridge.handleMessage(group('回顾之前的“摄影方案”'));
    assert.ok(!JSON.stringify(turns().at(-1).params.input).includes(passive.text), 'reset is an archive search boundary');
  } finally { await bridge.close(); }
});

test('Failed QQ answers retain just the unsent chunks for the original sender across a restart', async () => {
  const directory = await temp();
  const config = configSchema.parse({ appId: 'outbox', cwd: directory, codexCommand: fixture, codexArgs: [directory],
    textChunkLimit: 100, streaming: false, access: { c2cMode: 'open', groupMode: 'open' } });
  const first = new FakeQQ(), next = new FakeQQ();
  const make = qq => new QQBridge(config, directory, qq, new CodexClient(config, quiet), quiet);
  let bridge = make(first);
  const post = (text, sender = 'alice') => bridge.handleMessage(message(text, 'group', 'team', sender));
  const realSend = first.sendMarkdown.bind(first);
  let attempt = 0, failed;
  first.sendMarkdown = async (target, text) => {
    if (++attempt === 2) { failed = text; throw new Error('offline'); }
    return realSend(target, text);
  };
  try {
    await bridge.start();
    await post('fixture-only-final-deltas ' + 'q'.repeat(120));
    assert.match(bridge.status().sessions[0].lastError, /bot-retry/);
    assert.equal(first.messages.length, 1);
    assert.ok(failed);
    await bridge.close();
    bridge = make(next);
    await bridge.start();
    await post('/bot-retry', 'bob');
    assert.match(next.messages.at(-1).text, /没有你可补发/);
    const offset = next.messages.length;
    await post('/bot-retry');
    assert.equal(next.messages[offset].text, failed);
    assert.equal(next.messages[offset].target.replyUserId, 'alice');
    await post('/bot-retry');
    assert.match(next.messages.at(-1).text, /没有你可补发/);
    assert.equal(requireTrace(directory).filter(r => r.method === 'turn/start').length, 1);
    const before = next.messages.length;
    await bridge.handleMessage(message('fixture-only-saved-answer'));
    assert.equal(next.messages.length, before + 1);
    assert.equal(next.messages.at(-1).text, 'Codex fixture reply: fixture-only-saved-answer');
    assert.equal(requireTrace(directory).filter(r => r.method === 'turn/start').length, 2);
  } finally { await bridge.close(); }
});

test('Independent history restores QQ turns at the right page boundary once, scoped to a peer', async () => {
  const root = await temp(), store = new ConversationStorage(root, { appId: 'first' });
  const peer = { scope: 'group', targetId: 'one' };
  const directory = join(store.paths(peer).directory, 'restored');
  await mkdir(directory, { recursive: true });
  const messages = ['a', 'b'].flatMap(turnId => ['user', 'assistant'].map(role => ({ id: turnId + role, role, turnId })));
  const save = (afterTurnId) => writeFile(join(directory, 'chat.json'), JSON.stringify({ threadId: 'chat', afterTurnId, messages }));
  await save('before');
  const page = { messages: [{ turnId: 'before' }, { turnId: 'after' }], turnIds: ['after', 'before'], nextCursor: 'older' };
  store.includeRestored({ ...peer, targetId: 'two' }, 'chat', page);
  assert.equal(page.messages.length, 2);
  store.includeRestored(peer, 'chat', page);
  store.includeRestored(peer, 'chat', page);
  assert.deepEqual(page.turnIds, ['after', 'b', 'a', 'before']);
  assert.deepEqual(page.messages.map(m => m.turnId), ['before', 'a', 'a', 'b', 'b', 'after']);
  const empty = { messages: [], turnIds: [], nextCursor: 'older' };
  store.includeRestored(peer, 'chat', empty);
  assert.equal(empty.messages.length, 0);
  await save(null);
  store.includeRestored(peer, 'chat', empty);
  assert.equal(empty.messages.length, 0);
  empty.nextCursor = null;
  store.includeRestored(peer, 'chat', empty);
  assert.deepEqual(empty.messages, messages);
});

test('Fresh pairing never grants owner rights by list order, group or mismatched sender', async () => {
  const directory = await temp();
  const store = new ConfigStore(directory);
  const controller = new BotController(store, quiet);
  assert.equal(store.read().access.permissionMode, 'owner');
  store.update({ streaming: false }); // settings can be saved before linking a bot
  await controller.configure({ appId: 'first' });
  assert.equal(store.read().access.isolateRoles, true);
  assert.equal(store.read().access.permissionMode, 'owner');
  assert.equal(store.read().nativeConversations, false, 'new installs keep QQ history independent of the desktop');
  await assert.rejects(controller.configure({ nativeConversations: true }), /独立会话/);
  assert.equal(store.read().nativeConversations, false);
  assert.deepEqual(store.bindingPatch({ appId: 'replacement', access: { ownerId: 'old' } }).access, { ownerId: '' });
  assert.equal(store.bindingPatch({ appId: 'first', nativeConversations: false }).nativeConversations, false);
  const config = store.update({ cwd: directory, codexCommand: fixture, codexArgs: [directory], sandbox: 'danger-full-access',
    access: { ownerId: 'alice', c2cMode: 'open', c2cAllow: ['bob','alice'], groupMode: 'open' }, nativeConversations: false });
  const qq = new FakeQQ(), bridge = new QQBridge(config, directory, qq, new CodexClient(config, quiet), quiet);
  try {
    await bridge.start();
    await bridge.handleMessage(message('unauthorized', 'c2c', 'alice', 'bob'));
    assert.equal(bridge.status().sessions.length, 0);
    await bridge.handleMessage(message('owner'));
    await bridge.handleMessage(message('guest', 'c2c', 'bob', 'bob'));
    await bridge.handleMessage(message('group', 'group', 'team', 'alice'));
    const peers = bridge.status().sessions;
    assert.deepEqual(peers.map(p => p.role), ['owner', 'guest', 'group']);
    assert.deepEqual(peers.map(p => p.permissions.sandbox), ['danger-full-access', 'read-only', 'read-only']);
    const calls = requireTrace(directory).filter(t => t.method === 'thread/start');
    for (const c of calls.slice(1)) {
      assert.equal(c.params.config['features.shell_tool'], false);
      assert.equal(c.params.config.web_search, 'disabled');
      assert.ok(!c.params.dynamicTools.some(t => t.name === 'qqbot_send_file'));
    }
    await bridge.handleMessage(message('/reset', 'group', 'team', 'alice'));
    assert.equal(bridge.status().sessions[2].threadId, peers[2].threadId);
    await bridge.handleMessage(message('/model other', 'c2c', 'bob', 'bob'));
    assert.equal(bridge.status().sessions[1].model, peers[1].model);
    assert.equal(requireTrace(directory).filter(t => t.method === 'turn/start').length, 3);
  } finally { await bridge.close(); await controller.stop(); }
});

test('QQ permission modes independently scope private and group grants, restore old chats and clear grants on rebind', async () => {
  const directory = await temp(), store = new ConfigStore(directory);
  assert.equal(configSchema.parse({ access: { isolateRoles: true } }).access.permissionMode, 'owner');
  assert.equal(configSchema.parse({ access: { isolateRoles: false } }).access.permissionMode, 'open');
  const config = store.update({ appId: 'roles', cwd: directory, streaming: false, codexCommand: fixture,
    codexArgs: [directory], sandbox: 'danger-full-access', access: { isolateRoles: true, ownerId: 'alice',
      c2cMode: 'allowlist', c2cAllow: ['alice', 'bob', 'charlie'], groupMode: 'allowlist', groupAllow: ['bob', 'team'] } });
  const qq = new FakeQQ(), client = new CodexClient(config, quiet), controller = new BotController(store, quiet);
  const bridge = new QQBridge(config, directory, qq, client, quiet);
  const grant = access => controller.configure({ access });
  const peers = () => bridge.status().sessions;
  const roles = () => peers().map(s => s.role);
  const send = (id, scope = 'c2c', sender = id) => bridge.handleMessage(message('hello', scope, id, sender));
  await bridge.start();
  controller.bridge = bridge; controller.connected = true;
  try {
    await send('alice'); await send('bob'); await send('charlie');
    await send('bob', 'group', 'alice'); await send('team', 'group', 'bob');
    assert.deepEqual(roles(), ['owner', 'guest', 'guest', 'group', 'group']);
    const ids = peers().map(s => s.threadId);
    const stale = store.publicConfig().access;
    await grant({ permissionMode: 'allowlist', permissionUsers: [' bob ', 'bob', '', 'blocked'], permissionGroups: ['team'] });
    assert.deepEqual(store.read().access.permissionUsers, ['bob', 'blocked']);
    assert.deepEqual(roles(), ['owner', 'trusted', 'guest', 'group', 'trusted']);
    assert.deepEqual(peers().map(s => s.permissions.sandbox), ['danger-full-access','danger-full-access','read-only','read-only','danger-full-access']);
    await assert.rejects(controller.configure({ access: { ownerId: 'bob' }, accessBaseline: stale }), /重新读取/);
    await assert.rejects(controller.configure({ access: { permissionMode: 'open' }, accessAppId: 'other' }), /机器人已更改/);
    await assert.rejects(grant({ permissionMode: 'unknown' }));
    await send('bob');
    assert.equal(peers()[1].lastError, undefined);
    assert.ok(requireTrace(directory).some(entry => entry.launch?.includes('thread_unload_delay_secs=0')));
    assert.equal(requireTrace(directory).filter(item => item.method === 'thread/resume').at(-1).params.sandbox, 'danger-full-access');
    await grant({ permissionUsers: [], permissionGroups: [] });
    await send('bob');
    const restricted = requireTrace(directory).filter(item => item.method === 'thread/resume').at(-1).params;
    assert.equal(restricted.sandbox, 'read-only');
    assert.equal(restricted.config['features.shell_tool'], false);
    assert.deepEqual(roles(), ['owner', 'guest', 'guest', 'group', 'group']);
    await grant({ permissionMode: 'open' });
    assert.equal(store.read().access.isolateRoles, false);
    assert.deepEqual(roles(), ['owner', 'configured', 'configured', 'configured', 'configured']);
    const count = requireTrace(directory).filter(item => item.method === 'turn/start').length;
    await send('blocked'); await send('other', 'group', 'bob'); await send('alice', 'c2c', 'bob');
    assert.equal(requireTrace(directory).filter(item => item.method === 'turn/start').length, count);
    await grant({ permissionMode: 'owner' });
    assert.deepEqual(roles(), ['owner', 'guest', 'guest', 'group', 'group']);
    assert.deepEqual(peers().map(s => s.threadId), ids);
    assert.ok(peers().every(s => !s.lastError && !s.busy && !s.queued));
    assert.equal(qq.closed, undefined);
  } finally { await controller.stop(); }
  await grant({ permissionMode: 'allowlist', permissionUsers: ['bob'], permissionGroups: ['team'] });
  await controller.configure({ appId: 'new-bot' });
  const reset = store.read().access;
  assert.equal(reset.permissionMode, 'owner');
  assert.equal(reset.ownerId, '');
  assert.deepEqual([reset.permissionUsers, reset.permissionGroups], [[], []]);
});

test('Desktop sidebar uses the window section ID, avoids duplicate items and never grabs the parent project', async () => {
  const caller = { threadId: 'origin', turnId: 'completed' };
  const origin = { caller: async () => caller };
  const target = { source: 'codex', hostId: 'local', threadId: 'native' };
  const folder = join(await temp(), 'QQ Bot');
  const sections = [], writes = [];
  const projects = [{ hostId: 'local', projectKind: 'local', projectId: 'workspace', path: resolve(folder, '..') }];
  const client = { async call(method, args, by) {
    assert.deepEqual(by, caller);
    if (method === 'list_threads') return { sections, threads: [{ id: 'native', hostId: 'local', projectId: 'workspace' }] };
    if (method === 'list_projects') return { projects };
    writes.push([method, args]);
    if (method === 'create_sidebar_section') sections.push({ name: args.name, sectionId: 'window-id', itemKeys: [] });
    if (method === 'move_thread_to_sidebar_section') {
      sections[0].itemKeys.push('codex:thread:local:' + args.threadId);
      return args;
    }
  }};
  await syncDesktopSidebar(client, origin, 'QQ Bot');
  await syncDesktopSidebar(client, origin, 'QQ Bot', 'native', folder);
  await syncDesktopSidebar(client, origin, 'QQ Bot', 'native', folder);
  assert.deepEqual(writes, [['create_sidebar_section', { name: 'QQ Bot' }],
    ['move_thread_to_sidebar_section', { ...target, sectionId: 'window-id' }]]);
  projects.push({ hostId: 'local', projectKind: 'local', projectId: 'exact', path: folder });
  await syncDesktopSidebar(client, origin, 'QQ Bot', 'native', folder);
  assert.deepEqual(writes.at(-1), ['move_thread_to_project', { ...target, projectId: 'exact' }]);
  sections.push({ name: 'QQ Bot', sectionId: 'unrelated', itemKeys: [] });
  await assert.rejects(syncDesktopSidebar(client, origin, 'QQ Bot', 'native', folder), /唯一定位/);
  assert.equal(writes.length, 3);
});

test('Native QQ sidebar groups chats, preserves isolated contexts and resumes only the mapped desktop thread', { timeout: 18000 }, async () => {
  const directory = await temp();
  const config = configSchema.parse({ appId: 'native', cwd: directory, codexCommand: fixture, codexArgs: [directory],
    access: { c2cMode: 'open', groupMode: 'open' }, streaming: false, taskFeedback: false, sandbox: 'read-only' });
  assert.equal(config.nativeConversations, false);
  const trace = () => readFileSync(join(directory, 'protocol.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  const nativeCalls = method => trace().filter(item => item.method === method && item.desktopHome === process.env.CODEX_HOME);
  const saved = key => new SessionStore(directory).get('native:' + key);
  const qq = new FakeQQ();
  const open = () => new QQBridge(config, directory, qq, new CodexClient(config, quiet), quiet);
  let bridge = open();
  await writeFile(join(directory, 'native-fixture'), '');
  await bridge.start();
  try {
    await bridge.handleMessage(message('legacy'));
    const old = saved('c2c:alice').threadId;
    assert.ok(old);
    assert.equal(nativeCalls('thread/start').length, 0);
    bridge.applyThreadSettings({ ...config, nativeConversations: true });
    await bridge.handleMessage(message('still isolated'));
    assert.equal(saved('c2c:alice').threadId, old);
    assert.equal(saved('c2c:alice').nativeThreadIds, undefined);
    await bridge.manageSession('group', 'team', 'rename', { name: '摄影' });
    await writeFile(join(directory, 'fail-move'), '');
    const group = text => message(text, 'group', 'team', 'owner');
    await bridge.handleMessage(group('first native'));
    const id = saved('group:team').threadId;
    assert.ok(id && id !== old);
    assert.deepEqual(saved('group:team').nativeThreadIds, [id]);
    assert.equal(saved('group:team').sidebarPending, true);
    assert.match(bridge.status().sessions.find(item => item.threadId === id).sidebarError, /fixture sidebar/);
    assert.equal(qq.messages.filter(item => item.target.scope === 'group').length, 1);
    assert.equal(nativeCalls('turn/start').length, 1);
    const runtimeHome = nativeCalls('thread/start')[0].runtimeHome;
    assert.equal(runtimeHome, join(process.env.QQBOT_DATA_DIR, 'native-home'));
    for (const name of ['sessions', 'archived_sessions', 'generated_images', 'thread-writer-locks']) {
      assert.equal(await realpath(join(runtimeHome, name)), await realpath(join(process.env.CODEX_HOME, name)));
    }
    assert.ok(trace().some(item => item.launch?.includes('thread_unload_delay_secs=0')));
    assert.equal(nativeCalls('thread/start')[0].params.sandbox, 'read-only');
    assert.equal(nativeCalls('thread/start')[0].params.config['memories.use_memories'], false);
    assert.equal(nativeCalls('thread/unsubscribe').at(-1).params.threadId, id);
    await bridge.close();
    await rm(join(directory, 'fail-move'));
    bridge = open();
    await bridge.start();
    assert.equal(saved('group:team').sidebarPending, undefined);
    assert.equal(nativeCalls('thread/name/set').at(-1).params.name, '群聊 · 摄影');
    assert.equal(nativeCalls('turn/start').length, 1, 'restoring sidebar must not replay a QQ message');
    const [section] = JSON.parse(await readFile(join(directory, 'sections.json'), 'utf8'));
    assert.equal(section.name, 'QQ Bot');
    await writeFile(join(directory, 'sections.json'), JSON.stringify([{ ...section, name: '聊天' }]));
    await bridge.handleMessage(message('private', 'c2c', 'team', 'team'));
    const other = saved('c2c:team').threadId;
    assert.ok(other && other !== id);
    assert.equal(nativeCalls('thread/name/set').at(-1).params.name, '私聊 · team');
    assert.deepEqual(nativeCalls('thread/section/move').at(-1).params, { threadId: other, sectionId: section.id });
    assert.equal(nativeCalls('threadSection/create').length, 1);
    assert.equal(nativeCalls('project/create').length, 1);
    const [project] = JSON.parse(await readFile(join(directory, 'projects.json'), 'utf8'));
    assert.equal(project.name, 'QQ Bot');
    assert.deepEqual(nativeCalls('thread/metadata/update').at(-1).params, { threadId: other, projectId: project.id });
    bridge.applyThreadSettings({ ...config, nativeConversations: false });
    await writeFile(join(directory, 'native-busy'), '');
    await bridge.handleMessage(group('do not take over'));
    assert.match(bridge.status().sessions.find(item => item.threadId === id).lastError, /正在 Codex/);
    assert.equal(nativeCalls('turn/start').length, 2);
    await rm(join(directory, 'native-busy'));
    await bridge.handleMessage(group('resume existing'));
    assert.equal(nativeCalls('thread/resume').at(-1).params.threadId, id);
    assert.equal(nativeCalls('turn/start').at(-1).params.threadId, id);
    assert.equal(nativeCalls('thread/start').length, 2);
    const before = qq.messages.length;
    bridge.client.desktop().emitNotification({ method: 'item/completed', params: { threadId: id, turnId: 'manual',
      item: { type: 'agentMessage', id: 'desktop', phase: 'final_answer', text: 'private desktop message' } } });
    await bridge.manageSession('group', 'team', 'rename', { name: '风景' });
    assert.equal(nativeCalls('thread/name/set').at(-1).params.name, '群聊 · 风景');
    assert.equal(qq.messages.length, before);
    await bridge.handleMessage(group('/new'));
    await bridge.handleMessage(group('isolated again'));
    assert.equal(saved('group:team').previousThreadId, id);
    assert.equal(bridge.status().sessions.find(item => item.scope === 'group').native, false);
    assert.equal(nativeCalls('turn/start').length, 3);
    const jobs = new DesktopTasks(directory, quiet, async () => {}, () => true);
    try {
      await assert.rejects(jobs.dispatch(group('').target, id, 'loop'), /QQ 聊天/);
      await assert.rejects(jobs.read(other), /QQ 聊天/);
    } finally { jobs.close(); }
  } finally { await bridge.close(); }
});

test('QQ interim replies reach the original chat before the final answer without tool logs, duplicates or image captions', { timeout: 15000 }, async () => {
  const directory = await temp();
  const config = configSchema.parse({ appId: 'interim', cwd: directory, codexCommand: fixture, codexArgs: [directory],
    access: { c2cMode: 'open', groupMode: 'open' }, imageGeneration: { imageOnly: true }, taskFeedback: false });
  assert.equal(config.showToolResults, false);
  assert.equal(config.sendInterimReplies, true);
  const qq = new FakeQQ(), client = new CodexClient(config, quiet), bridge = new QQBridge(config, directory, qq, client, quiet);
  const first = '已确认需求，正在核对执行结果。';
  const count = text => qq.messages.filter(item => item.text === text).length;
  await bridge.start();
  try {
    const incoming = message('reasoning-ui-probe', 'group', 'team', 'requester');
    const run = bridge.handleMessage(incoming);
    await waitFor(() => bridge.broker.list().length && count(first));
    const peer = [...bridge.peers.values()][0], active = peer.active;
    assert.ok(active && !active.ending, 'the source turn is still awaiting input');
    assert.deepEqual(qq.messages.find(item => item.text === first).target, incoming.target);
    const emit = (method, params) => bridge.notification({ method, params: { threadId: peer.threadId, turnId: active.id, ...params } });
    const comment = (id, text) => emit('item/completed', { item: { type: 'agentMessage', phase: 'commentary', id, text } });
    const second = '压缩包已打开，接下来核对文件。';
    const update = { type: 'agentMessage', phase: 'commentary', id: 'second', text: '' };
    emit('item/started', { item: update });
    emit('item/agentMessage/delta', { itemId: update.id, delta: '压缩包已打开' });
    assert.equal(count(second), 0);
    comment(update.id, second);
    comment(update.id, second);
    await active.chain;
    assert.equal(count(second), 1);
    emit('item/started', { item: update });
    comment(update.id, second);
    comment('replayed-new-id', second);
    comment('blank', '  ');
    await active.chain;
    assert.equal(count(second), 1);
    assert.ok(!qq.messages.some(item => item.text === '压缩包已打开'));
    const references = (await readFile(bridge.references.path(incoming.target), 'utf8')).trim().split('\n').map(JSON.parse);
    assert.equal(references.filter(item => item.isBot && item.text === second).length, 1);
    const off = { ...config, sendInterimReplies: false };
    assert.equal(bridge.requiresRestart(off), false);
    bridge.applyThreadSettings(off);
    comment('off', '中途回复已关闭');
    await active.chain;
    assert.equal(count('中途回复已关闭'), 0);
    bridge.applyThreadSettings({ ...config, sendInterimReplies: true });
    qq.failNextMarkdown = true;
    comment('failed', '未送达');
    await active.chain;
    assert.equal(qq.failedSends, 1);
    bridge.submitLocal('group', 'team', '1');
    await run;
    assert.equal(count(first), 1);
    assert.equal(count(second), 1);
    assert.equal(qq.messages.filter(item => item.text.includes('Codex fixture reply:')).length, 1);
    assert.ok(!qq.messages.some(item => /Get-Date|fixture working|核对进度|核对完成|must-not-display/.test(item.text)));
    assert.equal(qq.streams.length, 0);

    const privateRun = bridge.handleMessage(message('reasoning-ui-probe'));
    await waitFor(() => bridge.broker.list().length && count(first) === 2);
    assert.equal(qq.messages.findLast(item => item.text === first).target.scope, 'c2c');
    bridge.submitLocal('c2c', 'alice', '1');
    await privateRun;
    assert.equal(count(first), 2);
    assert.equal(qq.messages.filter(item => item.text.includes('Codex fixture reply:')).length, 2);
  } finally { await bridge.close(); }
});

test('QQ task progress, delivery replay, queued text bursts, queue positions and cancellation stay scoped to the chat', { timeout: 12000 }, async t => {
  const directory = await temp();
  const config = configSchema.parse({ appId: 'progress', cwd: directory, streaming: false, maxQueue: 3,
    sessionIdleTimeout: 0, codexCommand: fixture, codexArgs: [directory], access: { c2cMode: 'open', groupMode: 'open' } });
  const qq = new FakeQQ(), client = new CodexClient(config, quiet), notices = [];
  qq.sendTaskNotice = async (target, text) => notices.push({ target, text });
  const bridge = new QQBridge(config, directory, qq, client, quiet);
  const incoming = (text, sender = 'alice') => message(text, 'group', 'team', sender);
  const status = () => bridge.status().sessions[0];
  const peer = () => [...bridge.peers.values()][0];
  const turns = () => requireTrace(directory).filter(item => item.method === 'turn/start');
  await bridge.start();
  try {
    const original = incoming('hang');
    const nativeTimer = globalThis.setTimeout;
    // Capture the notice only. The child RPC also has a 60 s deadline and must keep its real clock.
    let remind;
    const timer = t.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) => {
      if (ms === 60_000 && !remind) remind = callback;
      return nativeTimer(callback, ms, ...args);
    });
    const initial = bridge.handleMessage(original);
    await waitFor(() => peer()?.active?.id);
    timer.mock.restore();
    assert.equal(notices.length, 0);
    remind();
    assert.equal(notices.length, 1);
    assert.match(notices[0].text, /已运行.*bot-status/);
    assert.equal(status().task.waiting, 0);
    const startTime = status().task.startedAt;
    const bob = incoming('part one', 'bob');
    const pending = [bridge.handleMessage(bob), bridge.handleMessage({ ...bob }), bridge.handleMessage(incoming('part two', 'bob')),
      bridge.handleMessage(incoming('part two', 'carol'))];
    assert.equal(status().queued, 3);
    assert.equal(status().task.waiting, 2);
    assert.equal(status().task.startedAt, startTime);
    assert.deepEqual(notices.slice(1).map(item => item.target.replyUserId), ['bob', 'carol']);
    assert.match(notices[1].text, /第 1 位/);
    assert.match(notices[2].text, /第 2 位/);
    await bridge.handleMessage(incoming('/bot-status'));
    assert.match(qq.messages.at(-1).text, /排队 2 项/);
    await client.call('turn/interrupt', { threadId: peer().threadId, turnId: peer().active.id });
    await Promise.all([initial, ...pending]);
    await bridge.handleMessage({ ...bob });
    assert.equal(turns().length, 3);
    assert.ok(currentText(turns()[1]).endsWith('part one\npart two'));
    assert.ok(!groupContext(turns()[1]).messages.some(item => item.text === 'part one'));
    assert.ok(currentText(turns()[2]).endsWith('part two'));
    assert.equal(status().task, undefined);
    const changes = { ...config, mergeQueuedText: false, taskFeedback: false };
    assert.equal(bridge.requiresRestart(changes), false);
    bridge.applyThreadSettings(changes);
    const held = bridge.handleMessage(incoming('hang again'));
    await waitFor(() => peer()?.active?.id);
    const separate = [bridge.handleMessage(incoming('one')), bridge.handleMessage(incoming('two'))];
    assert.equal(status().task.waiting, 2);
    await bridge.handleMessage(incoming('/stop'));
    await Promise.all([held, ...separate]);
    assert.equal(notices.length, 3);
    assert.equal(turns().length, 4);
    assert.equal(status().task, undefined);
  } finally { await bridge.close(); await rm(directory, { recursive: true, force: true }); }
});

test('Steering stays on the active turn and sender, with a single queue fallback for explicit rejection', { timeout: 10000 }, async () => {
  const directory = await temp();
  const config = configSchema.parse({ appId: 'steer-fixture', cwd: directory, streaming: false, messageHandling: 'steer',
    sessionIdleTimeout: 0, codexCommand: fixture, codexArgs: [directory], access: { c2cMode: 'open', groupMode: 'open' } });
  const qq = new FakeQQ(), client = new CodexClient(config, quiet);
  const bridge = new QQBridge(config, directory, qq, client, quiet);
  const calls = method => requireTrace(directory).filter(item => item.method === method);
  await bridge.start();
  try {
    const initial = bridge.handleMessage(message('hang', 'group', 'team'));
    const active = () => [...bridge.peers.values()][0]?.active;
    await waitFor(() => active()?.id);
    const expectedTurnId = active().id;
    const other = bridge.handleMessage(message('separate member task', 'group', 'team', 'bob'));
    const rejected = bridge.handleMessage(message('fixture-unsupported-steer', 'group', 'team'));
    await waitFor(() => calls('turn/steer').length === 1 && bridge.status().sessions[0].queued === 3);
    await bridge.handleMessage(message('fixture-unconfirmed-steer', 'group', 'team'));
    assert.match(bridge.status().sessions[0].lastError, /fixture acknowledgement failed/);
    await bridge.handleMessage(message('additional instructions', 'group', 'team'));
    await Promise.all([initial, other, rejected]);

    const starts = calls('turn/start');
    const groupText = item => currentText(item).split('\n').at(-1);
    assert.deepEqual(starts.map(groupText), ['hang', 'separate member task', 'fixture-unsupported-steer']);
    const steers = calls('turn/steer');
    assert.deepEqual(steers.map(groupText), ['fixture-unsupported-steer', 'fixture-unconfirmed-steer', 'additional instructions']);
    assert.ok(steers.every(item => item.params.expectedTurnId === expectedTurnId && item.params.threadId === starts[0].params.threadId));
    assert.ok(qq.messages.some(item => item.text.includes('additional instructions') && item.target.replyUserId === 'alice'));
    assert.ok(qq.messages.some(item => item.text.includes('separate member task') && item.target.replyUserId === 'bob'));
    const peer = [...bridge.peers.values()][0];
    assert.equal(peer.loaded, true);
    peer.lastActive = 0;
    const unsubscribes = calls('thread/unsubscribe').length;
    await bridge.evictIdle();
    assert.equal(calls('thread/unsubscribe').length, unsubscribes);
    assert.equal(peer.loaded, true, 'a zero timeout retains the idle subscription');
  } finally { await bridge.close(); }
});

test('QQ pairing updates the selected allowlist and keeps slash commands independent of conversation access', { timeout: 10000 }, async () => {
  const directory = await temp();
  const store = new ConfigStore(directory);
  const config = store.update({ appId: 'pairing-fixture', appSecret: 'fixture-secret', cwd: directory, streaming: false,
    codexCommand: fixture, codexArgs: [directory], access: { c2cMode: 'allowlist', groupMode: 'allowlist', commandMode: 'allowlist' } });
  const qq = new FakeQQ(), controller = new BotController(store, quiet), client = new CodexClient(config, quiet);
  const bridge = new QQBridge(config, directory, qq, client, quiet, undefined, undefined, undefined,
    incoming => controller.claimPairing(incoming, config.appId));
  controller.bridge = bridge;
  await bridge.start();
  try {
    const now = Date.now();
    const c2c = await controller.invoke('pairing', { scope: 'c2c' });
    assert.match(c2c.code, /^QQ-[A-F0-9]{16}$/);
    assert.ok(c2c.expiresAt >= now + 600000 && c2c.expiresAt <= Date.now() + 600000);
    await bridge.handleMessage(message(c2c.code, 'group', 'team'));
    assert.match(qq.messages.at(-1).text, /对应的私聊或群聊/);
    const baseline = store.publicConfig().access;
    await bridge.handleMessage(message(c2c.code));
    assert.deepEqual(store.read().access.c2cAllow, ['alice']);
    assert.deepEqual(store.read().access.commandAllow, []);
    await assert.rejects(controller.configure({ access: { c2cAllow: ['old-edit'] }, accessBaseline: baseline }), /重新读取/);
    await bridge.handleMessage(message('/bot-version'));
    assert.match(qq.messages.at(-1).text, /没有 QQ 命令权限/);
    await bridge.handleMessage(message('ordinary task with commands restricted'));
    assert.match(qq.messages.at(-1).text, /Codex fixture reply: ordinary task/);

    const command = await controller.invoke('pairing', { scope: 'command' });
    await bridge.handleMessage(message(command.code));
    await bridge.handleMessage(message('/bot-version'));
    assert.match(qq.messages.at(-1).text, /^QQ Bot [\d.]+$/);
    await bridge.handleMessage(message(command.code, 'c2c', 'bob', 'bob'));
    const before = qq.messages.length;
    await bridge.handleMessage(message('/bot-version', 'c2c', 'bob', 'bob'));
    assert.equal(qq.messages.length, before, 'pairing for commands grants no chat admission');

    const group = await controller.invoke('pairing', { scope: 'group' });
    await bridge.handleMessage(message(`<@fixture-bot> ${group.code}`, 'group', 'team'));
    const secondGroup = message(group.code, 'group', 'second-team');
    secondGroup.shouldAnswer = false;
    await bridge.handleMessage(secondGroup);
    assert.deepEqual(store.read().access.groupAllow, ['team', 'second-team']);
    await controller.configure({ access: { c2cAllow: [] } });
    await bridge.handleMessage(message(c2c.code));
    assert.match(qq.messages.at(-1).text, /生成新码/);
    assert.deepEqual(store.read().access.c2cAllow, []);
    const clock = Date.now;
    Date.now = () => group.expiresAt;
    try { await bridge.handleMessage(message(group.code, 'group', 'expired-team')); }
    finally { Date.now = clock; }
    assert.match(qq.messages.at(-1).text, /已过期/);
    assert.deepEqual(store.read().access.groupAllow, ['team', 'second-team']);
    assert.deepEqual(requireTrace(directory).filter(item => item.method === 'turn/start').map(currentText), ['ordinary task with commands restricted']);
  } finally { await bridge.close(); }
});

test('Active QQ tasks survive global settings saves, preserve queued messages and archive before shutdown', { timeout: 10000 }, async () => {
  const directory = await temp();
  const store = new ConfigStore(directory);
  const config = store.update({ appId: 'settings-fixture', appSecret: 'fixture-secret', cwd: directory, streaming: false,
    codexCommand: fixture, codexArgs: [directory], access: { c2cMode: 'open', groupMode: 'open' } });
  const warnings = [], errors = [];
  const logger = { ...quiet, warn: text => warnings.push(text), error: text => errors.push(text) };
  const qq = new FakeQQ();
  const client = new CodexClient(config, logger);
  const bridge = new QQBridge(config, directory, qq, client, logger);
  const controller = new BotController(store, logger);
  await bridge.start();
  // Use the real controller and native JSONL child with a local QQ transport.
  controller.bridge = bridge; controller.connected = true;
  try {
    const first = bridge.handleMessage(message('local-question settings-save', 'group', 'team'));
    await waitFor(() => bridge.status().pending.length === 1);
    const before = bridge.status().sessions[0];
    const launchedBeforeSave = requireTrace(directory).filter(item => item.launch).length;
    const second = bridge.handleMessage(message('queued settings message', 'group', 'team', 'bob'));
    await waitFor(() => bridge.status().sessions[0].queued === 2);
    await assert.rejects(controller.configure({ access: { permissionMode: 'owner' } }), /权限变更涉及/);
    assert.equal(store.read().access.permissionMode, 'open');
    const state = await controller.configure({ ...store.publicConfig(), model: 'fixture-model', sandbox: 'danger-full-access' });
    assert.equal(state.sessions[0].threadId, before.threadId);
    assert.equal(state.sessions[0].busy, true);
    assert.equal(state.sessions[0].queued, 2);
    assert.equal(state.sessions[0].task.phase, '等待回答或确认');
    assert.equal(state.sessions[0].task.waiting, 1);
    assert.equal(state.pending.length, 1, 'an ordinary clarification remains answerable after changing permissions');
    assert.equal(state.config.approvalPolicy, 'never');
    assert.equal(qq.closed, undefined, 'saving permissions must not disconnect QQ');
    await assert.rejects(controller.configure({ requireMention: false }), /等待当前任务/);
    assert.equal(store.read().requireMention, true, 'a connection change is rejected before writing the configuration');
    await controller.configure({ ...store.publicConfig() });
    const pending = bridge.status().pending[0];
    await bridge.handleMessage(message(`/answer ${pending.token} 1`, 'group', 'team'));
    await Promise.all([first, second]);
    assert.equal(qq.messages.filter(item => item.text.startsWith('Codex fixture reply:')).length, 2);
    const trace = requireTrace(directory);
    assert.equal(trace.filter(item => item.launch).length, launchedBeforeSave, 'saving settings does not start another Codex child');
    assert.equal(trace.filter(item => item.method === 'turn/interrupt').length, 0);
    const resumed = trace.filter(item => item.method === 'thread/resume').at(-1);
    assert.equal(resumed.params.threadId, before.threadId);
    assert.equal(resumed.params.model, 'fixture-model');
    assert.equal(resumed.params.sandbox, 'danger-full-access');
    assert.equal(resumed.params.approvalPolicy, 'never');
    assert.equal(resumed.params.excludeTurns, true, 'conversation history uses its existing paginated read path');
    const effective = trace.filter(item => item.effectiveTurn).map(item => item.effectiveTurn);
    assert.equal(effective[0].sandbox, 'workspace-write', 'a settings save leaves the active turn on its original execution scope');
    assert.equal(effective[1].model, 'fixture-model');
    assert.equal(effective[1].sandbox, 'danger-full-access', 'the queued turn uses the new configuration rather than a subscribed cached thread');
    assert.equal(effective[1].approvalPolicy, 'never');
    assert.ok(!trace.some(item => item.ignoredResumeOverrides), 'the next turn is not a rejoin with ignored configuration changes');
    await controller.configure({ sandbox: 'workspace-write', approvalPolicy: 'on-request' });
    const approvalTask = bridge.handleMessage(message('permission-policy-probe pending approval', 'group', 'team'));
    await waitFor(() => bridge.status().pending.some(item => item.kind === 'approval'));
    await controller.configure({ sandbox: 'danger-full-access' });
    await approvalTask;
    assert.equal(bridge.status().pending.length, 0, 'full access resolves existing approval requests');
    const approved = requireTrace(directory).filter(item => item.permissionPolicyProbe).at(-1).permissionPolicyProbe;
    assert.equal(approved.command.decision, 'accept'); assert.equal(approved.file.decision, 'accept');
    assert.equal(approved.permissions.scope, 'session');
    const fileBytes = Buffer.alloc(700000, 0x41);
    const upload = { scope: 'group', target_id: 'team', action: 'upload', upload_id: '11111111-1111-4111-8111-111111111111', file_name: '我的附件.txt', file_size: fileBytes.length };
    let uploaded;
    for (let offset = 0; offset < fileBytes.length; offset += 256 * 1024) {
      uploaded = await controller.invoke('session', { ...upload, offset, data: fileBytes.subarray(offset, offset + 256 * 1024).toString('base64') });
      assert.equal(uploaded.received, Math.min(offset + 256 * 1024, fileBytes.length));
      if (offset === 0) await assert.rejects(controller.invoke('session', { ...upload, offset: 1, data: 'QQ==' }), /上传位置不一致/);
    }
    assert.deepEqual(await readFile(uploaded.file_path), fileBytes);
    assert.ok(uploaded.file_path.includes(join('files', 'direct')));
    assert.ok(uploaded.file_path.endsWith('我的附件.txt'));
    await assert.rejects(controller.invoke('session', { ...upload, target_id: 'unknown', offset: 0, data: 'QQ==' }), /已有的 QQ 会话/);
    await assert.rejects(controller.invoke('session', { ...upload, file_size: 0, offset: 0, data: 'QQ==' }), /非空/);
    await assert.rejects(controller.invoke('session', { ...upload, file_size: 30 * 1024 * 1024, offset: 0, data: 'QQ==' }), /不超过/);
    await assert.rejects(controller.invoke('session', { ...upload, offset: 0, data: Buffer.alloc(300000).toString('base64') }), /无效的文件分片/);
    const turnsBeforeFile = requireTrace(directory).filter(item => item.method === 'turn/start').length;
    assert.equal((await controller.invoke('session', { scope: 'group', target_id: 'team', action: 'sendFile', file_path: uploaded.file_path })).sent, true);
    assert.equal(qq.files.at(-1).fileName, '我的附件.txt');
    assert.equal(requireTrace(directory).filter(item => item.method === 'turn/start').length, turnsBeforeFile, 'direct files do not start an AI turn');
    await assert.rejects(controller.invoke('session', { scope: 'c2c', target_id: 'alice', action: 'sendFile', file_path: uploaded.file_path }), /其他 QQ 会话/);
    const shutdownTask = bridge.handleMessage(message('hang shutdown task', 'group', 'team'));
    await waitFor(() => bridge.status().sessions[0].busy);
    await controller.stop();
    await shutdownTask;
    const archive = JSON.parse(await readFile(join(before.storage.history, before.threadId + '.json'), 'utf8'));
    assert.ok(archive.messages.some(item => item.text === 'hang shutdown task'));
    assert.deepEqual(warnings, [], 'shutdown finishes archives while the Codex connection is still writable');
    assert.deepEqual(errors, [], 'an explicit shutdown is not reported as message processing failure');
    await assert.rejects(client.call('thread/turns/list', { threadId: before.threadId }), /未启动或已关闭/);
  } finally { await controller.dispose(); }
});

test('Context reset and compaction report progress, retain settings and recover after failure or cancellation', { timeout: 10000 }, async () => {
  const directory = await temp();
  const store = new ConfigStore(directory);
  const config = store.update({ appId: 'context-fixture', appSecret: 'fixture-secret', cwd: directory, streaming: false,
    codexCommand: fixture, codexArgs: [directory], access: { c2cMode: 'open', groupMode: 'open' }, autoCompact: false, autoCompactThreshold: 10 });
  assert.equal('autoCompact' in config, false, 'retired plugin controls cannot disable native automatic compaction');
  assert.equal('autoCompactThreshold' in JSON.parse(await readFile(store.path, 'utf8')), false);
  const qq = new FakeQQ();
  const warnings = [];
  const client = new CodexClient(config, quiet), refresh = client.refreshThreadTools.bind(client), indexed = [];
  client.refreshThreadTools = async (id, tools, options) => {
    if (!options?.created) return refresh(id, tools, options);
    const thread = (await client.call('thread/read', { threadId: id, includeTurns: false })).thread;
    assert.ok(thread.path, 'new-thread indexing waits until the first native turn has persisted history');
    await readFile(thread.path);
    indexed.push(id);
    await refresh(id, tools, options);
    return true;
  };
  const bridge = new QQBridge(config, directory, qq, client, { ...quiet, warn: text => warnings.push(text) });
  const controller = new BotController(store, quiet);
  await bridge.start(); controller.bridge = bridge; controller.connected = true;
  const current = () => bridge.status().sessions.find(item => item.peerId === 'team');
  const group = text => message(text, 'group', 'team');
  const control = value => writeFile(join(directory, 'compaction.json'), JSON.stringify(value));
  const waitOperation = async () => { await waitFor(() => current().contextOperation?.status !== 'running'); return current().contextOperation; };
  try {
    await bridge.handleMessage(group('original group history'));
    assert.deepEqual(indexed, [current().threadId], 'the first reply completes and then populates its derived index');
    await bridge.handleMessage(group('long-command-failure'));
    assert.equal(indexed.length, 1, 'an indexed active conversation needs no extra repair on each reply');
    const failedCommand = (await controller.conversation('group', 'team')).activities.find(item => item.label === '运行命令');
    assert.equal(failedCommand.status, 'failed', 'a nonzero exit code is a failure even when the command item is completed');
    assert.match(failedCommand.detail, /退出码：1/);
    assert.match(failedCommand.detail, /PASS: preceding output/);
    assert.match(failedCommand.detail, /FINAL FAILURE: preserved error at the end/);
    assert.ok(failedCommand.detail.length <= 4000);
    assert.ok(warnings.some(text => text.includes('FINAL FAILURE: preserved error at the end')), 'runtime logs retain the actual failure reason');
    const warning = warnings.find(text => text.includes('QQ tool failed: commandExecution'));
    assert.match(warning, /exit 1/);
    assert.doesNotMatch(warning, /[\r\n]|fixture-command|PASS: preceding output/);
    await bridge.manageSession('group', 'team', 'rename', { name: '群聊名称' });
    await bridge.manageSession('group', 'team', 'configure', { prompt: 'exclusive-role', model: 'fixture-model', sandbox: 'danger-full-access' });
    await bridge.handleMessage(group('history with saved settings'));
    const before = current();
    await control({ delayMs: 80 });
    const accepted = await controller.session('group', 'team', 'compact');
    assert.equal(accepted.sessions.find(item => item.peerId === 'team').contextOperation.status, 'running');
    await assert.rejects(bridge.manageSession('group', 'team', 'compact'), /正在进行/);
    const queued = bridge.handleMessage(group('message queued during compaction'));
    await queued;
    assert.equal((await waitOperation()).status, 'completed');
    assert.equal(current().threadId, before.threadId);
    assert.ok(qq.messages.some(item => item.text.includes('message queued during compaction')));
    await control({ status: 'failed' });
    await controller.session('group', 'team', 'compact');
    assert.equal((await waitOperation()).status, 'failed');
    assert.match(current().contextOperation.message, /fixture compaction failed/);
    await bridge.handleMessage(group('message after failed compaction'));
    assert.ok(qq.messages.at(-1).text.includes('message after failed compaction'), 'a failed compaction must not poison the message queue');
    await control({ status: 'hang' });
    await controller.session('group', 'team', 'compact');
    await waitFor(() => current().busy);
    await controller.session('group', 'team', 'stop');
    assert.equal(current().contextOperation.status, 'cancelled');
    await bridge.handleMessage(group('message after cancelled compaction'));
    assert.ok(qq.messages.at(-1).text.includes('message after cancelled compaction'));
    config.processingTimeoutMs = 60;
    await controller.session('group', 'team', 'compact');
    assert.equal((await waitOperation()).status, 'failed');
    assert.match(current().contextOperation.message, /压缩超时/);
    config.processingTimeoutMs = 1800000;
    await control({ resetDelayMs: 60 });
    const hanging = bridge.handleMessage(group('hang old context'));
    await waitFor(() => current().busy);
    const discarded = bridge.handleMessage(group('discard queued old context'));
    const resetting = await controller.session('group', 'team', 'reset');
    assert.equal(resetting.sessions.find(item => item.peerId === 'team').contextOperation.status, 'running');
    await bridge.handleMessage({ ...group('passive message after reset request'), shouldAnswer: false });
    const after = bridge.handleMessage(group('new message after reset request'));
    await Promise.all([hanging, discarded, after]);
    assert.equal((await waitOperation()).status, 'completed');
    assert.notEqual(current().threadId, before.threadId);
    assert.equal(current().previousThreadId, before.threadId);
    assert.deepEqual(current().settings, before.settings);
    assert.equal(current().name, '群聊名称');
    const turn = requireTrace(directory).filter(item => item.method === 'turn/start').at(-1);
    assert.ok(currentText(turn).includes('new message after reset request'));
    assert.deepEqual(groupContext(turn).messages.map(item => item.text), ['passive message after reset request']);
    assert.ok(!requireTrace(directory).some(item => item.method === 'turn/start' && currentText(item).includes('discard queued old context')));
    const archived = JSON.parse(await readFile(join(before.storage.history, before.threadId + '.json'), 'utf8'));
    assert.ok(archived.messages.some(item => item.text === 'history with saved settings'));
    const empty = await controller.session('c2c', 'empty-peer', 'compact');
    assert.equal(empty.sessions.find(item => item.peerId === 'empty-peer').threadId, undefined);
    await waitFor(() => bridge.status().sessions.find(item => item.peerId === 'empty-peer').contextOperation.status === 'completed');
    const usageControl = value => writeFile(join(directory, 'context-usage.json'), JSON.stringify(value));
    await assert.rejects(bridge.manageSession('group', 'team', 'configure', { autoCompact: false }));
    await assert.rejects(bridge.manageSession('group', 'team', 'configure', { autoCompactThreshold: 70 }));
    await usageControl({ usedTokens: 90000, windowTokens: 100000 });
    await bridge.handleMessage(group('fill context to ninety percent'));
    assert.equal(current().contextUsage.usedTokens, 90000, 'context uses the last request, not cumulative billed tokens');
    assert.equal(current().contextUsage.windowTokens, 100000);
    const originalThread = current().threadId;
    const compactCount = () => requireTrace(directory).filter(item => item.method === 'thread/compact/start').length;
    const beforeAuto = compactCount();
    await bridge.handleMessage(group('high usage alone must not trigger plugin compaction'));
    assert.equal(compactCount(), beforeAuto, 'Codex decides whether and when automatic compaction runs');
    await control({ delayMs: 60 }); await usageControl({ usedTokens: 2000, windowTokens: 100000 });
    const automatic = bridge.handleMessage(group('native-auto-compact during the reply'));
    await waitFor(() => current().contextOperation?.automatic && current().contextOperation.status === 'running');
    await automatic;
    assert.equal(compactCount(), beforeAuto, 'native progress events never cause a second manual compaction request');
    assert.equal(current().threadId, originalThread);
    assert.equal(current().contextOperation.status, 'completed');
    assert.equal(current().contextUsage.usedTokens, 2000);
    assert.equal(current().contextUsage.stale, undefined, 'the next model response supplies a new measurement');
    assert.deepEqual(current().contextSettings, { contextWindow: 0 });
    assert.equal('autoCompact' in current().settings, false);
    await control({ status: 'failed' }); await usageControl({ usedTokens: 3000, windowTokens: 100000 });
    await bridge.handleMessage(group('native-auto-compact failed in Codex'));
    assert.equal(current().contextOperation.status, 'failed');
    assert.match(current().contextOperation.message, /fixture native compaction failed/);
    await bridge.handleMessage(group('continue after failed native compaction'));
    assert.ok(qq.messages.at(-1).text.includes('continue after failed native compaction'));
    await control({ status: 'hang' });
    const nativePending = bridge.handleMessage(group('native-auto-compact interrupted by user'));
    await waitFor(() => current().contextOperation?.automatic && current().contextOperation.status === 'running');
    await controller.session('group', 'team', 'stop'); await nativePending;
    assert.equal(current().contextOperation.status, 'cancelled');
    await bridge.handleMessage(group('continue after cancelled native compaction'));
    assert.ok(qq.messages.at(-1).text.includes('continue after cancelled native compaction'));
    assert.equal(compactCount(), beforeAuto);
    const selectedThread = current().threadId;
    const nextContextConfig = { ...config, contextWindow: 128000 };
    assert.equal(bridge.requiresRestart(nextContextConfig), false, 'global context length applies without reconnecting QQ');
    store.update({ contextWindow: 128000 }); bridge.applyThreadSettings(nextContextConfig);
    const lastResume = () => requireTrace(directory).filter(item => item.method === 'thread/resume' && item.params.threadId === selectedThread).at(-1).params;
    await usageControl({ usedTokens: 3000 });
    await bridge.handleMessage(group('inherit the global context length'));
    assert.equal(lastResume().config.model_context_window, 128000);
    for (const key of ['model_auto_compact_token_limit', 'model_post_turn_compact_threshold_percent', 'async_compaction_threshold_percent']) {
      assert.equal(key in lastResume().config, false, 'native compaction policy inherits Codex configuration');
    }
    assert.equal(current().contextUsage.windowTokens, 128000);
    await bridge.manageSession('group', 'team', 'configure', { contextWindow: 64000 });
    assert.equal(current().contextUsage.stale, true, 'old capacity statistics are stale until the next response');
    await bridge.handleMessage(group('use an independent context length'));
    assert.equal(lastResume().config.model_context_window, 64000);
    assert.equal(current().contextUsage.windowTokens, 64000);
    await bridge.handleMessage(message('another group inherits globally', 'group', 'other-team'));
    const otherThread = bridge.status().sessions.find(item => item.peerId === 'other-team').threadId;
    assert.equal(requireTrace(directory).filter(item => item.method === 'thread/start').at(-1).params.config.model_context_window, 128000);
    store.update({ contextWindow: 256000 }); bridge.applyThreadSettings({ ...config, contextWindow: 256000 });
    assert.equal(current().contextSettings.contextWindow, 64000, 'a session override survives global changes');
    await bridge.handleMessage(message('updated inherited context length', 'group', 'other-team'));
    assert.equal(requireTrace(directory).filter(item => item.method === 'thread/resume' && item.params.threadId === otherThread).at(-1).params.config.model_context_window, 256000);
    await bridge.manageSession('group', 'team', 'configure', { contextWindow: 0 });
    await bridge.handleMessage(group('explicit model default despite a global override'));
    assert.equal('model_context_window' in lastResume().config, false);
    assert.equal(current().contextUsage.windowTokens, 100000);
    await bridge.manageSession('group', 'team', 'configure', { contextWindow: null });
    await bridge.handleMessage(group('restore global context inheritance'));
    assert.equal(lastResume().config.model_context_window, 256000);
    assert.equal(current().threadId, selectedThread, 'context length changes preserve the conversation');
    await assert.rejects(bridge.manageSession('group', 'team', 'configure', { contextWindow: -1 }));
    await assert.rejects(bridge.manageSession('group', 'team', 'configure', { contextWindow: 1.5 }));
    assert.throws(() => store.update({ contextWindow: -1 }));
    store.update({ contextWindow: 0 }); bridge.applyThreadSettings({ ...config, contextWindow: 0 });
    await usageControl({ usedTokens: 3000, windowTokens: 100000 });
    await bridge.handleMessage(group('continue with model defaults and retained context'));
    const saved = JSON.parse(await readFile(join(directory, 'sessions.json'), 'utf8'));
    assert.equal(saved['context-fixture:group:team'].contextWindow, null);
    assert.equal(saved['context-fixture:group:team'].contextUsage.usedTokens, 3000);
    await controller.stop();
    delete saved['context-fixture:group:team'].contextUsage;
    saved['context-fixture:group:team'].autoCompact = false;
    saved['context-fixture:group:team'].autoCompactThreshold = 10;
    await writeFile(join(directory, 'sessions.json'), JSON.stringify(saved));
    const migrated = new SessionStore(directory).get('context-fixture:group:team');
    assert.equal('autoCompact' in migrated, false);
    assert.equal('autoCompactThreshold' in migrated, false);
    assert.equal(migrated.threadId, selectedThread, 'retiring plugin compaction settings keeps the same native thread');
    assert.equal(migrated.prompt, 'exclusive-role');
    assert.equal('autoCompact' in JSON.parse(await readFile(join(directory, 'sessions.json'), 'utf8'))['context-fixture:group:team'], false);
    const restored = new QQBridge(config, directory, new FakeQQ(), new CodexClient(config, quiet), quiet);
    try {
      await restored.start();
      assert.equal(restored.status().sessions.find(item => item.peerId === 'team').contextUsage.usedTokens, 3000, 'existing native rollout usage can be restored without a new model call');
    } finally { await restored.close(); }
  } finally { await controller.dispose(); }
});

test('Pending QQ interactions are scoped to the request owner, peer and lifetime', { timeout: 5000 }, async () => {
  const qq = new FakeQQ();
  const broker = new InteractionBroker(qq, 30);
  const target = message('').target;
  const answer = broker.ask({ requestId: 1, threadId: 'thread-a', target, senderId: 'alice', text: 'Confirm command', options: ['Allow', 'Deny'] });
  const data = qq.messages.at(-1).opts.keyboard.content.rows[0].buttons[0].action.data;
  assert.equal(broker.interaction({ target: { scope: 'group', targetId: 'other' }, senderId: 'alice', data }), false);
  assert.equal(await answer, null, 'timeout grants nothing');
  assert.equal(broker.interaction({ target, senderId: 'alice', data }), false);
  const next = broker.ask({ requestId: 2, threadId: 'thread-a', target, senderId: 'alice', text: 'Which name?', options: [], freeText: true });
  assert.equal(broker.text(message('  ')), false);
  assert.equal(broker.text(message('Custom answer')), true);
  assert.equal(await next, 'Custom answer');
  const multiple = broker.ask({ requestId: 3, threadId: 'thread-a', target, senderId: 'alice', text: 'Choose several', options: ['A', 'B', 'C'], multiple: true });
  assert.equal(broker.text(message('1,3')), true);
  assert.deepEqual(JSON.parse(await multiple), ['A', 'C']);
  const local = broker.ask({ requestId: 4, threadId: 'thread-a', target, senderId: 'qqbot-local-ui', text: 'Local approval', options: ['Allow', 'Deny'] });
  assert.equal(broker.localText({ scope: 'group', targetId: 'other' }, '1'), false);
  assert.equal(broker.localText(target, '1'), true);
  assert.equal(await local, 'Allow');
  const question = broker.ask({ requestId: 5, threadId: 'thread-a', target, senderId: 'alice', text: 'Name?', options: [], freeText: true, kind: 'question' });
  const approval = broker.ask({ requestId: 6, threadId: 'thread-a', target, senderId: 'alice', text: 'Approval?', options: ['允许一次', '拒绝'], kind: 'approval' });
  broker.settleApprovals('thread-a', true);
  assert.equal(await approval, '允许一次');
  assert.equal(broker.list().length, 1, 'permission changes do not answer ordinary questions');
  assert.equal(broker.text(message('/preset coding')), false, 'preset commands are not consumed as a free-text answer');
  assert.equal(broker.text(message('/newspaper title')), true, 'only exact command names bypass the pending question');
  assert.equal(await question, '/newspaper title');
  broker.close();
});

test('Passive replies honor private/group windows and quotas without reviving expired message IDs', (context) => {
  let now = 1_000_000;
  context.mock.method(Date, 'now', () => now);
  for (const scope of ['c2c', 'group']) {
    const target = { scope, targetId: 'quota-' + scope, msgId: 'quota-message-' + scope };
    const limiter = new ReplyLimiter(replyPolicy[scope]);
    cacheMsgId(scope, target.targetId, target.msgId);
    const expected = scope === 'c2c' ? 4 : 5;
    for (let index = 0; index < expected; index++) assert.equal(resolveReplyTarget(target, limiter, false).msgId, target.msgId);
    assert.equal(resolveReplyTarget(target, limiter, false).msgId, undefined);
  }
  const start = now;
  const privateTarget = { scope: 'c2c', targetId: 'window-private', msgId: 'window-private-message' };
  const groupTarget = { scope: 'group', targetId: 'window-group', msgId: 'window-group-old' };
  const privateLimiter = new ReplyLimiter(replyPolicy.c2c);
  const groupLimiter = new ReplyLimiter(replyPolicy.group);
  cacheMsgId('c2c', privateTarget.targetId, privateTarget.msgId);
  cacheMsgId('group', groupTarget.targetId, groupTarget.msgId);
  now = start + 4 * 60_000;
  assert.equal(resolveReplyTarget(groupTarget, groupLimiter, false).msgId, groupTarget.msgId);
  cacheMsgId('group', groupTarget.targetId, 'window-group-new');
  now = start + 5 * 60_000;
  assert.equal(resolveReplyTarget(groupTarget, groupLimiter, false).msgId, 'window-group-new', 'explicit expired ID cannot bypass cache age');
  now = start + 9 * 60_000;
  for (let index = 0; index < 2; index++) assert.equal(resolveReplyTarget(groupTarget, groupLimiter, false).msgId, undefined);
  assert.equal(groupLimiter.checkLimit(groupTarget.msgId).allowed, false);
  assert.equal(groupLimiter.checkLimit(groupTarget.msgId).allowed, false, 'checking twice cannot resurrect an expired quota');
  now = start + 31 * 60_000;
  assert.equal(resolveReplyTarget(privateTarget, privateLimiter, false).msgId, privateTarget.msgId);
  cacheMsgId('c2c', privateTarget.targetId, privateTarget.msgId);
  now = start + 60 * 60_000;
  assert.deepEqual(getCachedReplyIds('c2c', privateTarget.targetId), [], 'redelivery does not extend the original 60-minute window');
  assert.equal(resolveReplyTarget(privateTarget, privateLimiter, false).msgId, undefined);
  assert.equal(resolveReplyTarget({ scope: 'c2c', targetId: 'unknown', msgId: 'unobserved-message' }, privateLimiter, false).msgId, undefined);
  const memberTarget = { scope: 'group', targetId: 'member-routing', msgId: 'alice-message', replyUserId: 'alice' };
  const memberLimiter = new ReplyLimiter({ ...replyPolicy.group, limit: 1 });
  cacheMsgId('group', memberTarget.targetId, 'alice-message', now, 'alice');
  cacheMsgId('group', memberTarget.targetId, 'bob-message', now, 'bob');
  assert.equal(resolveReplyTarget(memberTarget, memberLimiter, false).msgId, 'alice-message');
  assert.equal(resolveReplyTarget(memberTarget, memberLimiter, false).msgId, undefined, 'exhausted Alice replies must not be anchored to Bob messages');
});

test('Download CLI uses ALL_PROXY for remote files and NO_PROXY for excluded hosts', { timeout: 12000 }, async () => {
  const directory = await temp();
  const targets = [];
  const proxy = createServer((request, response) => {
    targets.push(new URL(request.url).hostname);
    response.end('via-proxy');
  });
  proxy.on('connect', (request, socket) => {
    targets.push(request.url.split(':')[0]);
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    socket.once('data', () => socket.end('HTTP/1.1 200 OK\r\nContent-Length: 9\r\nConnection: close\r\n\r\nvia-proxy'));
  });
  const direct = createServer((_request, response) => response.end('direct'));
  for (const server of [proxy, direct]) await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(https?|all|no)_proxy$/i.test(key)));
    env.ALL_PROXY = 'http://127.0.0.1:' + proxy.address().port;
    env.NO_PROXY = '127.0.0.1';
    const download = async url => {
      const { stdout } = await promisify(execFile)(process.execPath, [resolve('dist/cli.js'), 'download', url, directory, '1'], { env, timeout: 5000 });
      return readFile(JSON.parse(stdout).file_path, 'utf8');
    };
    assert.equal(await download('http://media.invalid/file.txt'), 'via-proxy');
    assert.equal(await download('http://127.0.0.1:' + direct.address().port + '/file.txt'), 'direct');
    assert.deepEqual(targets, ['media.invalid']);
  } finally {
    proxy.close(); direct.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('Downloads retry one transient connection failure within one deadline, retain network causes and preserve media limits', { timeout: 10000 }, async () => {
  const directory = await temp();
  const formats = { gif: Buffer.from('47494638396101000100', 'hex'), jpg: Buffer.from('ffd8ffe000104a46494600', 'hex'), png: Buffer.from('89504e470d0a1a0a0000', 'hex'),
    webp: Buffer.from('524946460000000057454250', 'hex'), bmp: Buffer.from('424d000000000000', 'hex'), unknown: Buffer.from([0xff]) };
  const server = createServer((request, response) => {
    if (request.url.startsWith('/format/')) { const format = request.url.split('/')[2].split('.')[0]; response.setHeader('content-type', 'image/png'); response.end(formats[format]); return; }
    if (request.url === '/missing') { response.writeHead(404); response.end('missing'); return; }
    if (request.url === '/large') { response.setHeader('content-length', 500); response.end(Buffer.alloc(500)); return; }
    response.setHeader('content-type', 'image/png');
    // FIN before the last HTTP chunk yields UND_ERR_SOCKET. An abrupt destroy
    // races with a TCP reset on Windows, so exercise that cause separately.
    if (request.url === '/cut') { response.writeHead(200); response.write('partial'); setTimeout(() => response.socket?.end(), 10); return; }
    response.end('download-fixture');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`, originalFetch = globalThis.fetch, attempts = new Map(), signals = new Map();
  globalThis.fetch = async (input, options) => {
    const url = new URL(input), key = url.pathname;
    const count = (attempts.get(key) || 0) + 1; attempts.set(key, count);
    const used = signals.get(key) || []; used.push(options.signal); signals.set(key, used);
    if (['/transient', '/attachment'].includes(key) && count === 1 || key === '/offline') {
      throw new TypeError('fetch failed', { cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }) });
    }
    if (key === '/certificate') throw new TypeError('fetch failed', { cause: Object.assign(new Error('certificate has expired'), { code: 'CERT_HAS_EXPIRED' }) });
    if (key === '/cut-reset') return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(Buffer.from('partial'));
        setTimeout(() => controller.error(new TypeError('terminated', {
          cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
        })), 10);
      },
    }));
    return originalFetch(input, options);
  };
  try {
    const file = await downloadFile(base + '/transient', directory, 1);
    assert.equal(await readFile(file, 'utf8'), 'download-fixture'); assert.ok(file.endsWith('.png'));
    assert.equal(attempts.get('/transient'), 2); assert.equal(signals.get('/transient')[0], signals.get('/transient')[1], 'retries share the total timeout');
    const media = new MediaStore(directory, configSchema.parse({ cwd: directory, media: { maxMB: 1 } }));
    let downloaded;
    const input = await media.inputs([{ url: base + '/attachment', filename: '群聊图片😀.png', content_type: 'image/png', size: 16 }], directory, path => { downloaded = path; });
    assert.equal(attempts.get('/attachment'), 2); assert.equal(await readFile(downloaded, 'utf8'), 'download-fixture');
    assert.ok(input.some(part => part.type === 'localImage' && part.path === downloaded));
    const kept = (await readdir(directory)).sort();
    await assert.rejects(downloadFile(base + '/offline', directory, 1), /127\.0\.0\.1.*fetch failed.*ECONNRESET/);
    assert.equal(attempts.get('/offline'), 2, 'a persistent network outage stops after one retry');
    await assert.rejects(downloadFile(base + '/certificate', directory, 1), /CERT_HAS_EXPIRED/); assert.equal(attempts.get('/certificate'), 1);
    await assert.rejects(downloadFile(base + '/missing', directory, 1), /HTTP 404/); assert.equal(attempts.get('/missing'), 1);
    await assert.rejects(downloadFile(base + '/large', directory, 0.0001), /大小上限/);
    await assert.rejects(downloadFile(base + '/cut', directory, 1), /127\.0\.0\.1.*UND_ERR_SOCKET/);
    assert.equal(attempts.get('/cut'), 1);
    await assert.rejects(downloadFile(base + '/cut-reset', directory, 1), /127\.0\.0\.1.*terminated.*ECONNRESET/);
    await assert.rejects(media.inputs([{ url: base + '/cut-reset', filename: 'partial.png', content_type: 'image/png', size: 32 }], directory),
      /127\.0\.0\.1.*terminated.*ECONNRESET/);
    assert.equal(attempts.get('/cut-reset'), 2, 'neither path retries partial media');
    assert.deepEqual((await readdir(directory)).sort(), kept, 'failed transfers leave no partial files or extra successful downloads');
    for (const [format, bytes] of Object.entries(formats)) {
      const filename = format + '.png'; let actual;
      const input = await media.inputs([{ url: base + '/format/' + filename, filename, content_type: format === 'gif' ? 'image' : 'image/png', size: bytes.length }], directory, path => { actual = path; });
      assert.ok(actual.endsWith(format === 'unknown' ? '.png' : '.' + format));
      assert.ok((await readFile(actual)).equals(bytes), 'format correction never re-encodes the original attachment');
      assert.ok(input.some(part => part.type === 'localImage' && part.path === actual));
      const downloaded = await downloadFile(base + '/format/' + filename, directory, 1);
      assert.ok(downloaded.endsWith(format === 'unknown' ? '.png' : '.' + format));
      assert.ok((await readFile(downloaded)).equals(bytes));
    }
    let jpeg;
    await media.inputs([{ url: base + '/format/jpg.png', filename: 'original.jpeg', content_type: 'image/png', size: formats.jpg.length }], directory, path => { jpeg = path; });
    assert.ok(jpeg.endsWith('original.jpeg'), 'an equivalent JPEG suffix stays unchanged');
  } finally { globalThis.fetch = originalFetch; server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
});

test('Tencent SDK uses actual HTTP/WebSocket QQ frames; media inputs and outgoing files obey size/path limits', { timeout: 15000 }, async t => {
  const directory = await temp(); const outside = await temp();
  await writeFile(join(directory, 'output.txt'), 'allowed');
  await writeFile(join(outside, 'outside.txt'), 'denied');
  const config = configSchema.parse({ cwd: directory, media: { maxMB: 0.0001 } });
  const media = new MediaStore(directory, config);
  const requests = [];
  let rosterAllowed = true;
  let rejectBroadcastTail = false;
  let base;
  const http = createServer(async (request, response) => {
    if (request.url === '/image' || request.url === '/large') { response.end(request.url === '/large' ? Buffer.alloc(500) : Buffer.from('image-data')); return; }
    let body = ''; for await (const chunk of request) body += chunk;
    requests.push({ path: request.url, body: body ? JSON.parse(body) : {} });
    response.setHeader('content-type', 'application/json');
    if (request.url === '/app/getAppAccessToken') response.end(JSON.stringify({ access_token: 'fixture-qq-token', expires_in: '7200' }));
    else if (request.url === '/gateway') response.end(JSON.stringify({ url: base.replace('http:', 'ws:') + '/ws' }));
    else if (request.url.startsWith('/v2/groups/team/members')) {
      if (!rosterAllowed) { response.writeHead(403).end(JSON.stringify({ code: 11253, message: 'fixture roster unavailable' })); return; }
      const second = request.url === '/v2/groups/team/members?cursor=next%2F%2B';
      response.end(JSON.stringify({ members: second ? [{ member_openid: 'bob', username: 'Bob' }] :
        [{ member_openid: 'alice', username: 'Alice' }, { member_openid: 'bot', bot: true }],
        next_cursor: second ? '' : 'next/+' }));
    }
    else if (request.url === '/v2/groups/voice-duration/upload_prepare') {
      response.end(JSON.stringify({ upload_id: 'long-voice', block_size: requests.at(-1).body.file_size, parts: [] }));
    }
    else if (request.url.endsWith('/files')) {
      if (request.url === '/v2/groups/voice-duration/files' && (requests.at(-1).body.upload_id || requests.at(-1).body.file_type === 3)) {
        response.writeHead(400).end(JSON.stringify({ message: '上传音频时长超过限制' }));
        return;
      }
      if (request.url === '/v2/groups/gif-expiry/files') {
        cacheMsgId('group', 'gif-expiry', 'expired-during-upload', Date.now() - replyPolicy.group.ttlMs, 'alice');
        cacheMsgId('group', 'gif-expiry', 'fresh-after-upload', Date.now(), 'alice');
      }
      response.end(JSON.stringify({ file_uuid: 'fixture-file', file_info: 'fixture-file-info', ttl: 3600 }));
    }
    else if (request.url === '/v2/groups/gif-retry/messages' && requests.at(-1).body.msg_id === 'rejected-by-qq') {
      response.writeHead(400).end(JSON.stringify({ message: 'msgid已经过期,不能回复' }));
    }
    else if (request.url === '/v2/groups/text-expired/messages' && requests.at(-1).body.msg_id === 'too-old') {
      response.writeHead(400).end(JSON.stringify({ message: 'msgid已经过期,不能回复' }));
    }
    else if (request.url === '/v2/groups/text-busy/messages' && requests.filter(r => r.path === request.url).length === 1) {
      response.writeHead(400).end(JSON.stringify({ message: '系统繁忙，请稍后重试' }));
    }
    else if (rejectBroadcastTail && requests.at(-1).body.markdown?.content === '乙'.repeat(100)) {
      rejectBroadcastTail = false;
      response.writeHead(403).end(JSON.stringify({ code: 22009, message: 'fixture tail rejected' }));
    }
    else response.end(JSON.stringify({ id: 'response-' + requests.length, timestamp: new Date().toISOString() }));
  });
  const sockets = new WebSocketServer({ server: http });
  // Leave time for the first ACK before the SDK sends its first periodic heartbeat.
  t.mock.method(Math, 'random', () => 0.25);
  let gateway;
  let sequence = 0;
  sockets.on('connection', (socket) => {
    gateway = socket;
    socket.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 1000 } }));
    socket.on('message', (raw) => {
      const frame = JSON.parse(raw);
      if (frame.op === 2) socket.send(JSON.stringify({ op: 0, s: ++sequence, t: 'READY', d: { session_id: 'qq-fixture-session', user: { id: 'bot' } } }));
      if (frame.op === 6) socket.send(JSON.stringify({ op: 0, s: ++sequence, t: 'RESUMED', d: {} }));
      if (frame.op === 1) socket.send(JSON.stringify({ op: 11, d: null }));
    });
  });
  await new Promise((resolve) => http.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${http.address().port}`;
  const previousBase = process.env.QQBOT_BASE_URL;
  const previousToken = process.env.QQBOT_TOKEN_BASE_URL;
  delete process.env.QQBOT_BASE_URL;
  delete process.env.QQBOT_TOKEN_BASE_URL;
  const originalFetch = globalThis.fetch;
  const apiOrigins = new Set();
  globalThis.fetch = (input, options) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    if (url.origin !== base) {
      apiOrigins.add(url.origin);
      return originalFetch(new URL(url.pathname + url.search, base), options);
    }
    return originalFetch(input, options);
  };
  const qqConfig = configSchema.parse({ cwd: directory, appId: 'fixture-app', appSecret: 'fixture-secret', access: { c2cMode: 'open', groupMode: 'open' } });
  assert.equal(qqConfig.replyToEveryone, false, 'everyone replies default to off for existing configurations');
  const qq = new QQTransport(qqConfig, quiet);
  let online = false, reconnects = 0;
  qq.onDisconnected = () => { online = false; };
  qq.onConnected = () => { online = true; reconnects++; };
  if (previousBase === undefined) delete process.env.QQBOT_BASE_URL; else process.env.QQBOT_BASE_URL = previousBase;
  if (previousToken === undefined) delete process.env.QQBOT_TOKEN_BASE_URL; else process.env.QQBOT_TOKEN_BASE_URL = previousToken;
  try {
    const messages = [];
    await qq.connect(async (message) => { messages.push(message); }, () => false);
    assert.equal(qq.connectionStatus().state, 'connected');
    await waitFor(() => Number.isFinite(qq.connectionStatus().heartbeatMs));
    const event = (type, data) => gateway.send(JSON.stringify({ op: 0, s: ++sequence, t: type, d: { id: 'msg-' + sequence, timestamp: new Date().toISOString(), ...data } }));
    event('C2C_MESSAGE_CREATE', { author: { user_openid: 'alice' }, content: 'hi from QQ', attachments: [] });
    event('GROUP_MESSAGE_CREATE', { author: { member_openid: 'alice' }, group_openid: 'team', content: 'not mentioned', attachments: [] });
    event('GROUP_AT_MESSAGE_CREATE', { author: { member_openid: 'alice', username: 'Alice' }, group_openid: 'team', content: 'group mention event without markup', attachments: [] });
    event('GROUP_AT_MESSAGE_CREATE', { author: { member_openid: 'bob', username: 'Bob' }, group_openid: 'team', content: 'second group member', attachments: [] });
    await waitFor(() => messages.length === 4);
    assert.equal(messages[0].senderId, 'alice');
    assert.equal(messages[0].text, 'hi from QQ');
    assert.equal(messages[0].envelope, undefined, 'the SDK does not add a second, truncated copy of group history');
    assert.equal(messages[1].target.targetId, 'team');
    assert.equal(messages[1].shouldAnswer, false);
    assert.equal(messages[2].shouldAnswer, true, 'the official group AT event is accepted even without a literal mention tag');
    assert.equal(messages[2].target.scope, 'group');
    assert.equal(messages[2].senderName, 'Alice'); assert.equal(messages[3].senderName, 'Bob');
    const progress = { scope: 'group', targetId: 'interim-group', msgId: 'interim-id', replyUserId: 'alice' };
    cacheMsgId('group', progress.targetId, progress.msgId, Date.now(), 'alice');
    cacheMsgId('group', progress.targetId, 'interim-other', Date.now(), 'bob');
    assert.equal(qq.canSendInterimReply(progress, replyPolicy.group.limit - 1), true);
    assert.equal(qq.canSendInterimReply(progress, replyPolicy.group.limit), false, 'reserve the last reply and ignore other senders');
    cacheMsgId('group', progress.targetId, progress.msgId, Date.now() - replyPolicy.group.ttlMs - 1, 'alice');
    assert.equal(qq.canSendInterimReply(progress, 1), true, 'long-running tasks can still use normal text delivery after expiry');
    await qq.sendMarkdown(messages[2].target, 'group SDK reply');
    await qq.sendMarkdown(messages[3].target, 'second group SDK reply');
    assert.ok(requests.some((request) => request.path === '/v2/groups/team/messages' && request.body.markdown?.content === '<qqbot-at-user id="alice" />\ngroup SDK reply' && request.body.msg_id === messages[2].target.msgId));
    assert.ok(requests.some((request) => request.path === '/v2/groups/team/messages' && request.body.markdown?.content === '<qqbot-at-user id="bob" />\nsecond group SDK reply' && request.body.msg_id === messages[3].target.msgId));
    const localStore = new ConfigStore(directory);
    localStore.update(qqConfig);
    new SessionStore(directory).set('fixture-app:group:team', { name: 'Fixture group' });
    const bridge = new QQBridge(qqConfig, directory, qq, new CodexClient(qqConfig, quiet), quiet);
    const controller = new BotController(localStore, quiet);
    controller.bridge = bridge; controller.connected = true;
    for (const input of messages.slice(1, 4)) await bridge.handleMessage({ ...input, shouldAnswer: false });
    const group = { scope: 'group', target_id: 'team' };
    const members = await controller.invoke('session', { ...group, action: 'groupMembers' });
    assert.deepEqual(members, { source: 'qq', members: [{ id: 'alice', name: 'Alice' }], nextCursor: 'next/+' });
    const next = await controller.invoke('session', { ...group, action: 'groupMembers', cursor: members.nextCursor });
    assert.deepEqual(next.members, [{ id: 'bob', name: 'Bob' }]);
    rosterAllowed = false;
    assert.deepEqual(await controller.invoke('session', { ...group, action: 'groupMembers' }), {
      source: 'history', members: [{ id: 'bob', name: 'Bob' }, { id: 'alice', name: 'Alice' }],
    });
    const direct = (text, mention_ids, target = group) => controller.invoke('session', { ...target, action: 'send', text, mention_ids });
    assert.deepEqual(await direct('direct text', ['bob', 'alice', 'bob']), { sent: true });
    const sent = requests.at(-1);
    assert.equal(sent.path, '/v2/groups/team/messages');
    assert.equal(sent.body.markdown.content, '<qqbot-at-user id="bob" /> <qqbot-at-user id="alice" />\ndirect text');
    assert.equal(sent.body.msg_id, messages[3].target.msgId, 'member selection preserves the existing passive reply routing');
    await direct('', ['alice']);
    assert.equal(requests.at(-1).body.markdown.content, '<qqbot-at-user id="alice" />');
    const beforeInvalid = requests.length;
    await assert.rejects(direct('private', ['alice'], { scope: 'c2c', target_id: 'alice' }), /只有群聊/);
    await assert.rejects(direct('everyone', ['all']), /有效的群成员/);
    assert.equal(requests.length, beforeInvalid);
    const broadcast = (text, options = {}) => controller.invoke('session', { ...group, action: 'send', text, mention_everyone: true, ...options });
    await broadcast('');
    assert.equal(requests.at(-1).body.markdown.content, '<qqbot-at-everyone />');
    await assert.rejects(broadcast('private', { scope: 'c2c', target_id: 'alice' }), /只有群聊/);
    await assert.rejects(broadcast('mixed', { mention_ids: ['alice'] }), /全体成员或指定成员/);
    const splitOffset = requests.length;
    qqConfig.textChunkLimit = 120;
    const pendingText = '乙'.repeat(120);
    rejectBroadcastTail = true;
    const partial = await broadcast('甲'.repeat(100) + pendingText);
    assert.equal(partial.sent, false);
    assert.equal(partial.remaining_text, pendingText);
    await direct(partial.remaining_text, []);
    assert.equal(requests.slice(splitOffset).filter(request => request.body.markdown?.content.includes('<qqbot-at-everyone />')).length, 1);
    qqConfig.textChunkLimit = 4500;
    await qq.sendMarkdown(messages[0].target, 'SDK reply');
    await qq.sendFile(messages[0].target, join(directory, 'output.txt'), 'output.txt');
    const stream = qq.openStream(messages[0].target);
    await stream.update('stream via SDK');
    await stream.complete();
    await qq.sendMarkdown(messages[0].target, 'fourth passive reply');
    await qq.sendMarkdown(messages[0].target, 'quota exhausted');
    assert.ok(requests.some((request) => request.path === '/v2/users/alice/messages' && request.body.markdown?.content === 'SDK reply'));
    assert.ok(requests.some((request) => request.path === '/v2/users/alice/files' && request.body.file_data === Buffer.from('allowed').toString('base64')));
    assert.ok(requests.some((request) => request.path === '/v2/users/alice/stream_messages'));
    assert.ok(requests.some((request) => request.body.markdown?.content === 'fourth passive reply' && request.body.msg_id === messages[0].target.msgId));
    assert.ok(requests.some((request) => request.body.markdown?.content === 'quota exhausted' && !request.body.msg_id));
    assert.throws(() => qq.openStream(messages[0].target), /过期或达到次数上限/);
    event('C2C_MESSAGE_CREATE', { author: { user_openid: 'alice' }, content: '解释引用', message_type: 103,
      message_scene: { ext: ['msg_idx=current-ref==', 'ref_msg_idx=quoted-ref==', 'auth_token=must-not-enter-context'] },
      msg_elements: [{ msg_idx: 'wrong-ref', content: 'unrelated preview' }, { msg_idx: 'quoted-ref==', author: { user_openid: 'bob', username: 'Bob' },
        content: '引用正文'.repeat(100), attachments: [{ content_type: 'image/png', filename: 'quote.png', url: base + '/image' }],
        msg_elements: [{ msg_idx: 'nested-ref', author: { user_openid: 'alice', username: 'Alice' }, content: '更早的被引用消息' }],
      }] });
    event('GROUP_AT_MESSAGE_CREATE', { author: { member_openid: 'bob', username: 'Bob' }, group_openid: 'team', content: '', message_type: 103,
      message_scene: { ext: ['ref_msg_idx=forwarded-ref', 'msg_idx=current-group-ref'] },
      msg_elements: [{ content: '转发记录', msg_elements: [{ msg_idx: 'record-1', author: { member_openid: 'alice', username: 'Alice' }, content: '第一条记录' },
        { msg_idx: 'record-2', author: { member_openid: 'bob', username: 'Bob' }, ark_data: { prompt: '卡片内容', fields: { title: '文档标题', jump_url: 'https://example.com/doc' } } }] }],
    });
    await waitFor(() => messages.length === 6);
    assert.equal(messages[4].messageIndex, 'current-ref==');
    assert.equal(messages[4].reference.key, 'quoted-ref==', 'explicit ref_msg_idx wins over an unrelated first element');
    assert.equal(messages[4].reference.text, '引用正文'.repeat(100));
    assert.equal(messages[4].reference.senderId, 'bob'); assert.equal(messages[4].reference.senderName, 'Bob');
    assert.equal(messages[4].reference.attachments[0].filename, 'quote.png');
    assert.equal(messages[4].reference.references[0].text, '更早的被引用消息');
    assert.ok(!JSON.stringify(messages[4].reference).includes('must-not-enter-context'));
    assert.equal(messages[5].shouldAnswer, true); assert.equal(messages[5].text, '');
    assert.equal(messages[5].reference.references.length, 2);
    assert.match(messages[5].reference.references[1].text, /文档标题/);
    assert.deepEqual([...apiOrigins], ['https://api.bot.qq.com'], 'authentication and API traffic use the official unified domain');
    const inputs = await media.inputs([{ content_type: 'image/png', filename: 'capture.png', size: 10, url: base + '/image' }]);
    assert.equal(inputs[0].type, 'localImage');
    assert.equal(await readFile(inputs[0].path, 'utf8'), 'image-data');
    await assert.rejects(media.inputs([{ content_type: 'application/octet-stream', filename: 'big', size: 0, url: base + '/large' }]), /大小上限/);
    assert.equal(await media.allowedFile(join(directory, 'output.txt')), join(directory, 'output.txt'));
    await assert.rejects(media.allowedFile(join(outside, 'outside.txt')), /工作目录/);
    assert.equal(online, true);
    gateway.close(1001, 'fixture reconnect');
    await waitFor(() => !online);
    assert.ok(qq.connectionStatus().disconnectedAt);
    assert.equal(qq.connectionStatus().reason, 'fixture reconnect');
    assert.equal(qq.connectionStatus().reconnectAttempts, 1);
    assert.equal(qq.connectionStatus().heartbeatMs, undefined);
    await waitFor(() => online && reconnects === 2);
    await waitFor(() => Number.isFinite(qq.connectionStatus().heartbeatMs));
    assert.equal(qq.connectionStatus().reconnectAttempts, 0);
    assert.equal(qq.connectionStatus().reason, undefined);
    assert.equal(qq.connectionStatus().disconnectedAt, undefined);
    assert.ok(qq.connectionStatus().lastRecovery.durationMs >= 0);
    assert.equal(qq.connectionStatus().lastRecovery.attempts, 1);
    event('C2C_MESSAGE_CREATE', { author: { user_openid: 'alice' }, content: 'message after reconnect', attachments: [] });
    await waitFor(() => messages.length === 7);
    assert.equal(messages.at(-1).text, 'message after reconnect');
    event('GROUP_AT_MESSAGE_CREATE', { author: { member_openid: 'alice' }, group_openid: 'team', content: '<@all> everyone only', mentions: [{ scope: 'all', is_you: true }] });
    event('GROUP_AT_MESSAGE_CREATE', { author: { member_openid: 'alice' }, group_openid: 'team', content: '<@all> <@!bot> also ask the bot' });
    event('GROUP_MESSAGE_CREATE', { author: { member_openid: 'alice' }, group_openid: 'team', content: '<@all> structured direct mention', mentions: [{ scope: 'all' }, { is_you: true, id: 'bot' }] });
    event('GROUP_AT_MESSAGE_CREATE', { author: { member_openid: 'alice' }, group_openid: 'team', content: 'structured everyone only', mentions: [{ scope: 'all' }] });
    event('GROUP_AT_MESSAGE_CREATE', { author: { member_openid: 'alice' }, group_openid: 'team', content: '<@fixture-app> <@all> explicit application mention' });
    await waitFor(() => messages.length === 12);
    assert.deepEqual(messages.slice(-5).map(item => item.shouldAnswer), [false, true, true, false, true], 'everyone mentions stay in history without triggering a response unless the bot is also addressed');
    assert.equal(messages.at(-1).text, '<@all> explicit application mention', 'the SDK already removed the appId, leaving everyone intact');
    assert.equal(messages.at(-1).botMention, undefined);
    assert.equal(messages.at(-2).botMention, undefined);
    const settings = new ConfigStore(directory);
    settings.update({ replyToEveryone: true });
    qqConfig.replyToEveryone = new ConfigStore(directory).read().replyToEveryone;
    event('GROUP_AT_MESSAGE_CREATE', { author: { member_openid: 'alice' }, group_openid: 'team', content: '<@all> enabled everyone reply' });
    event('GROUP_MESSAGE_CREATE', { author: { member_openid: 'alice' }, group_openid: 'team', content: 'structured everyone reply', mentions: [{ scope: 'all' }] });
    event('GROUP_MESSAGE_CREATE', { author: { member_openid: 'alice' }, group_openid: 'team', content: 'ordinary group message' });
    event('GROUP_AT_MESSAGE_CREATE', { author: { member_openid: 'alice' }, group_openid: 'team', content: 'ordinary direct bot mention' });
    await waitFor(() => messages.length === 16);
    assert.deepEqual(messages.slice(-4).map(item => item.shouldAnswer), [true, true, false, true], 'enabling the saved setting accepts both everyone formats without answering unmentioned messages');
    settings.update({ replyToEveryone: false });
    qqConfig.replyToEveryone = new ConfigStore(directory).read().replyToEveryone;
    event('GROUP_MESSAGE_CREATE', { author: { member_openid: 'alice' }, group_openid: 'team', content: '<@all> disabled again' });
    event('GROUP_AT_MESSAGE_CREATE', { author: { member_openid: 'alice' }, group_openid: 'team', content: '<@all> <@!bot> direct mention still works' });
    await waitFor(() => messages.length === 18);
    assert.deepEqual(messages.slice(-2).map(item => item.shouldAnswer), [false, true]);
    event('GROUP_AT_MESSAGE_CREATE', { author: { member_openid: 'alice' }, group_openid: 'team', content: '<@group-bot-id> 早安' });
    event('GROUP_AT_MESSAGE_CREATE', { author: { member_openid: 'alice' }, group_openid: 'team', content: '<@other> <@!bot> 早安' });
    await waitFor(() => messages.length === 20);
    assert.equal(messages.at(-2).botMention, '<@group-bot-id> ');
    assert.equal(messages.at(-1).botMention, undefined, 'a leading mention of a different member remains part of the question');
    event('GROUP_AT_MESSAGE_CREATE', { author: { member_openid: 'bob' }, group_openid: 'team',
      content: '  <@group-bot-id> 这是什么', mentions: [{ scope: 'single', is_you: true }],
      message_scene: { ext: ['ref_msg_idx=quote=='] } });
    event('GROUP_AT_MESSAGE_CREATE', { author: { member_openid: 'bob' }, group_openid: 'team',
      content: '<@other> 这是别人的消息', mentions: [{ scope: 'single', member_openid: 'other', is_you: false }] });
    await waitFor(() => messages.length === 22);
    assert.equal(messages.at(-2).botMention, '<@group-bot-id> ');
    assert.equal(messages.at(-2).reference.key, 'quote==');
    assert.equal(messages.at(-1).botMention, undefined);
    const song = join(directory, '原始音频.MP3'); await writeFile(song, 'mp3-fixture');
    const picture = join(directory, 'preview.png'); await writeFile(picture, 'picture-fixture');
    const nativeVoice = join(directory, 'native.silk'); await writeFile(nativeVoice, 'voice-fixture');
    const uploads = () => requests.filter(request => request.path.endsWith('/files'));
    const beforeAudio = uploads().length;
    for (const target of [messages[0].target, messages[2].target]) {
      await qq.sendFile(target, song, '原始音频.MP3');
      await qq.sendFile(target, song, '原始音频.MP3', 'file');
      await qq.sendFile(target, song, '原始音频.MP3', 'voice');
      await qq.sendFile(target, picture, 'preview.png', 'file');
      await qq.sendFile(target, picture, 'preview.png');
      await qq.sendFile(target, nativeVoice, 'native.silk');
    }
    const audioUploads = uploads().slice(beforeAudio);
    assert.deepEqual(audioUploads.map(request => request.body.file_type), [4, 3, 4, 1, 3, 4, 3, 4, 1, 3], 'private and group delivery distinguish files from voice and image messages; auto/file reuse the same MP3 upload');
    assert.ok(audioUploads.filter(request => request.body.file_type === 4 && request.body.file_data === Buffer.from('mp3-fixture').toString('base64')).every(request => request.body.file_name === '原始音频.MP3'), 'MP3 file delivery preserves the filename and original bytes');
    assert.throws(() => qq.sendFile(messages[0].target, song, '原始音频.MP3', 'invalid'), /auto|file|voice/);
    assert.equal(uploads().length, beforeAudio + 10, 'invalid modes never issue a QQ upload');
    const voiceTarget = { scope: 'group', targetId: 'voice-duration' };
    const longVoicePath = join(directory, 'full-song.mp3');
    await writeFile(longVoicePath, Buffer.alloc(5 * 1024 * 1024));
    const beforeLongVoice = requests.length;
    const durationError = /超过 QQ 单条语音的时长限制.*可选择按文件发送/;
    await assert.rejects(qq.sendFile(voiceTarget, song, '原始音频.MP3', 'voice'), durationError);
    await assert.rejects(qq.sendFile(voiceTarget, longVoicePath, 'full-song.mp3', 'voice'), durationError);
    const rejected = requests.slice(beforeLongVoice);
    assert.deepEqual(rejected.map(request => [request.path.split('/').at(-1), request.body.file_type || request.body.upload_id]), [
      ['files', 3], ['upload_prepare', 3], ['files', 'long-voice'],
    ], 'QQ duration rejection stops both upload paths without sending a message or changing modes');
    await qq.sendFile(voiceTarget, song, '原始音频.MP3', 'file');
    assert.equal(requests.at(-2).body.file_type, 4);
    assert.equal(requests.at(-1).body.msg_type, 7);
    const gif = join(directory, '两帧动图.GIF');
    const gifBytes = Buffer.from('R0lGODlhBAAEAIEAAAAA/wAAAAAAAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQAGQAAACwAAAAABAAEAAAICQABCBxIsCCAgAAh+QQBGQABACwAAAAABAAEAIH///8AAAAAAAAAAAAICQABCBxIsCCAgAA7', 'base64');
    await writeFile(gif, gifBytes);
    const beforeGif = requests.length;
    cacheMsgId('group', 'gif-expiry', 'expired-during-upload', Date.now(), 'alice');
    await qq.sendFile({scope:'group',targetId:'gif-expiry',msgId:'expired-during-upload',replyUserId:'alice'}, gif, '两帧动图.GIF');
    const gifExpiry = requests.slice(beforeGif).filter(request => request.path.startsWith('/v2/groups/gif-expiry/'));
    assert.equal(gifExpiry.length, 2);
    assert.equal(gifExpiry[0].body.file_type, 1);
    assert.equal(gifExpiry[0].body.file_data, gifBytes.toString('base64'));
    assert.equal(gifExpiry[0].body.srv_send_msg, false);
    assert.equal(gifExpiry[1].body.msg_type, 7);
    assert.equal(gifExpiry[1].body.msg_id, 'fresh-after-upload');

    cacheMsgId('group', 'gif-retry', 'rejected-by-qq', Date.now(), 'alice');
    await qq.sendFile({scope:'group',targetId:'gif-retry',msgId:'rejected-by-qq',replyUserId:'alice'}, gif, '两帧动图.GIF', 'image');
    const gifRetry = requests.slice(beforeGif).filter(request => request.path.startsWith('/v2/groups/gif-retry/'));
    assert.equal(gifRetry.length, 3, 'a definitively expired reply retries only the message');
    assert.equal(gifRetry[0].body.file_type, 1);
    assert.equal(gifRetry[1].body.msg_id, 'rejected-by-qq');
    assert.equal(gifRetry[2].body.msg_id, undefined);
    cacheMsgId('group', 'text-expired', 'too-old', Date.now(), 'alice');
    cacheMsgId('group', 'text-expired', 'wrong-user', Date.now(), 'bob');
    cacheMsgId('group', 'text-expired', 'fresh', Date.now(), 'alice');
    await qq.sendMarkdown({scope:'group',targetId:'text-expired',msgId:'too-old',replyUserId:'alice'}, 'retry');
    assert.deepEqual(requests.filter(r => r.path === '/v2/groups/text-expired/messages').map(r => r.body.msg_id), ['too-old','fresh']);
    await qq.sendMarkdown({scope:'group',targetId:'text-busy'}, 'retry busy');
    assert.equal(requests.filter(r => r.path === '/v2/groups/text-busy/messages').length, 2);
    assert.deepEqual(gifRetry[2].body.media, gifRetry[1].body.media);
  } finally {
    qq.close();
    globalThis.fetch = originalFetch;
    for (const socket of sockets.clients) socket.terminate();
    await new Promise((resolve) => sockets.close(resolve));
    http.closeAllConnections();
    await new Promise((resolve) => http.close(resolve));
  }
});

test('Actual MCP stdio discovery and shared service setup page preserve credentials and serve only local authenticated requests', { timeout: 30000 }, async () => {
  const directory = await temp();
  const store = new ConfigStore(directory);
  assert.equal(store.read().autoStart, true);
  const manifest = JSON.parse(await readFile('.mcp.json', 'utf8'));
  assert.deepEqual(Object.keys(manifest.mcpServers), ['qqbot'], 'retain the existing tool namespace');
  store.update({ autoStart: false, appId: 'saved-app', appSecret: 'super-secret-fixture', cwd: directory, codexCommand: fixture, codexArgs: [directory] });
  const desktopAuthPath = join(process.env.CODEX_HOME, 'auth.json');
  const botAuthPath = join(directory, 'codex-home', 'auth.json');
  const login = (account, refresh, token) => ({ auth_mode: 'chatgpt', tokens: { account_id: account, access_token: token, refresh_token: 'fixture-refresh' }, last_refresh: refresh });
  const oldLogin = login('fixture-account', '2026-10-27T00:00:00Z', 'old-desktop-token');
  const desktopLogin = login('fixture-account', '2026-10-28T00:00:00Z', 'fresh-desktop-token');
  await mkdir(join(directory, 'codex-home'), { recursive: true });
  await writeFile(desktopAuthPath, JSON.stringify(desktopLogin));
  await writeFile(botAuthPath, JSON.stringify(oldLogin));
  const desktopConfigPath = join(process.env.CODEX_HOME, 'config.toml');
  const desktopConfig = `model = "fixture-model"\ndisable_response_storage = true\nnotify = ["fixture-desktop-notify"]\ndeveloper_instructions = '''\n[features]\nrmcp_client = true\n'''\n[features]\nrmcp_client = true\nmemories = true\n[model_providers.fixture]\nname = "Fixture provider"\n`;
  await writeFile(desktopConfigPath, desktopConfig);
  await writeFile(join(directory, 'sessions.json'), JSON.stringify({ 'saved-app:c2c:alice': { threadId: 'history-thread', prompt: 'old-private-role' }, 'saved-app:group:team': { prompt: 'group-role' } }));
  await writeFile(join(directory, 'thread-history.json'), JSON.stringify({ 'history-thread': Array.from({ length: 31 }, (_, index) => ({
    id: 'history-turn-' + index, status: index === 30 ? 'interrupted' : 'completed', durationMs: 350 + index * 1000, items: [
      { id: 'history-user-' + index, type: 'userMessage', content: [{ type: 'text', text: `<from>\nuser: Alice\n</from>\n\n<message>\nhistory question ${index}\n</message>` }] },
      { id: 'history-secret-' + index, type: 'reasoning', text: 'must-not-display' },
      { id: 'history-summary-' + index, type: 'reasoning', summary: ['**历史公开摘要**\n\n核对问题 ' + index], content: ['must-not-display-raw'] },
      { id: 'history-agent-' + index, type: 'agentMessage', text: 'history answer ' + index, phase: 'final_answer' },
      ...(index === 30 ? [
        { id: 'question-error', type: 'dynamicToolCall', tool: 'qqbot_ask_question', success: false, error: { message: 'fixture send failure' } },
        { id: 'question-cancelled', type: 'dynamicToolCall', tool: 'qqbot_ask_question', success: false, contentItems: [] },
      ] : []),
    ],
  })) }));
  const transport = new StdioClientTransport({ command: process.execPath, args: [resolve('dist/cli.js'), 'mcp'], env: { ...process.env, OPENAI_API_KEY: '', QQBOT_DATA_DIR: directory,
    CODEX_APP_TOOLS_PIPE_PATH: 'fixture-control-pipe', CODEX_THREAD_ID: '', CODEX_SESSION_ID: '',
    BROWSER_USE_ACCESS_EXECUTOR_ID: '["fixture-desktop"]', BROWSER_USE_ACCESS_PIPE_PATH: 'fixture-browser-pipe', BROWSER_USE_ACCESS_VERIFYING_IDENTITY: 'fixture-browser-key',
  }, stderr: 'pipe' });
  const client = new Client({ name: 'qqbot-integration-test', version: '1.0.0' });
  await client.connect(transport);
  try {
    assert.equal(client.getServerVersion().name, 'codex-qqbot');
    assert.equal(client.getServerVersion().title, 'QQ Bot');
    const pluginManifest = JSON.parse(await readFile('.codex-plugin/plugin.json', 'utf8'));
    assert.equal(client.getServerVersion().version, pluginManifest.version);
    const tools = (await client.listTools()).tools.map((tool) => tool.name);
    assert.deepEqual(tools.sort(), ['qqbot_browser', 'qqbot_configure', 'qqbot_desktop', 'qqbot_live', 'qqbot_models', 'qqbot_send_file', 'qqbot_send_message', 'qqbot_setup', 'qqbot_start', 'qqbot_status', 'qqbot_stop', 'qqbot_ui'].sort());
    const details = (await client.listTools()).tools;
    for (const catalog of [details, dynamicTools]) {
      const fields = catalog.find(tool => tool.name === 'qqbot_desktop').inputSchema.properties;
      for (const action of ['projects', 'create', 'dispatch']) assert.ok(fields.action.enum.includes(action));
      assert.equal(fields.project_id.type, 'string');
      assert.equal(fields.title.maxLength, 120);
    }
    assert.ok(details.every(tool => tool.title?.includes('QQ Bot')), 'all user-facing tool names use QQ Bot');
    const entry = details.find((tool) => tool.name === 'qqbot_setup');
    assert.equal(entry.title, 'QQ Bot');
    assert.deepEqual(entry._meta['openai/ui'].entrypoints, [{ type: 'global' }, { type: 'thread' }]);
    assert.deepEqual(details.find((tool) => tool.name === 'qqbot_ui')._meta.ui.visibility, ['app']);
    const resource = await client.readResource({ uri: entry._meta.ui.resourceUri });
    assert.equal(resource.contents[0].mimeType, 'text/html;profile=mcp-app');
    assert.match(resource.contents[0].text, /模型与预设/);
    assert.match(resource.contents[0].text, /id="tab-live"/);
    assert.match(resource.contents[0].text, /id="liveKeyInput" type="password"/);
    assert.ok(resource.contents[0].text.includes('sendInterimReplies'), 'the settings page has an independent interim reply switch');
    assert.ok(resource.contents[0].text.includes('imageGeneration.imageOnly'), 'the bundled settings form exposes the image-only switch');
    assert.ok(resource.contents[0].text.includes('imageGeneration.delivery'), 'the settings form exposes generated image delivery');
    const rejectedKey = await client.callTool({ name: 'qqbot_configure', arguments: { changes: { live: { apiKey: 'must-not-save' } } } });
    assert.equal(rejectedKey.isError, true);
    const liveSaved = await client.callTool({ name: 'qqbot_ui', arguments: { action: 'liveCredentials', payload: { apiKey: 'fixture-api-secret' } } });
    assert.ok(!liveSaved.isError, JSON.stringify(liveSaved));
    assert.equal(liveSaved.structuredContent.config.live.keyConfigured, true);
    assert.ok(!JSON.stringify(liveSaved).includes('fixture-api-secret'));
    await client.callTool({ name: 'qqbot_configure', arguments: { changes: { live: { enabled: true, voice: 'marin' } } } });
    assert.ok(JSON.parse(await readFile(store.path, 'utf8')).live.apiKey === 'fixture-api-secret', 'ordinary form saves retain the hidden key');
    const liveStatus = await client.callTool({ name: 'qqbot_live', arguments: { action: 'status' } });
    assert.deepEqual(liveStatus.structuredContent.jobs, []);
    const status = await client.callTool({ name: 'qqbot_status', arguments: {} });
    assert.ok(!JSON.stringify(status).includes('super-secret-fixture'));
    const boundStatus = await client.callTool({ name: 'qqbot_status', arguments: {}, _meta: { 'x-codex-turn-metadata': JSON.stringify({ thread_id: 'mcp-parent-thread' }) } });
    assert.ok(!boundStatus.isError);
    const routing = JSON.parse(await readFile(join(directory, 'desktop-attachment.json'), 'utf8'));
    assert.equal(routing.threadId, 'mcp-parent-thread', 'ordinary status calls refresh the parent desktop binding from request metadata');
    assert.equal(routing.browserEnvironment.BROWSER_USE_ACCESS_PIPE_PATH, 'fixture-browser-pipe');
    assert.ok(!JSON.stringify(boundStatus).includes('fixture-browser-key'));
    const setup = await client.callTool({ name: 'qqbot_setup', arguments: {} });
    assert.equal(setup.isError, undefined, JSON.stringify(setup));
    const state = JSON.parse(setup.content[0].text);
    assert.equal(state.running, false, 'disabled auto-start keeps a bound bot offline');
    const page = await fetch(state.url);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /QQ Bot/);
    const cookie = page.headers.get('set-cookie').split(';')[0];
    const base = new URL(state.url).origin;
    assert.equal((await fetch(base + '/api/status')).status, 403);
    const authenticated = await fetch(base + '/api/status', { headers: { cookie } });
    assert.equal(authenticated.status, 200);
    assert.ok(!(await authenticated.text()).includes('super-secret-fixture'));
    assert.deepEqual(await callService('status', { probe: true }, directory), { ready: true });
    const pollStatus = async knownRevision => (await fetch(base + '/api/status', {
      method: 'POST', headers: { cookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ knownRevision }),
    })).json();
    const initial = await pollStatus('');
    assert.ok(initial.revision && initial.config);
    const unchanged = await client.callTool({ name: 'qqbot_ui', arguments: { action: 'status', payload: { knownRevision: initial.revision } } });
    assert.equal(unchanged.structuredContent.unchanged, true);
    assert.ok(!('config' in unchanged.structuredContent) && !('sessions' in unchanged.structuredContent));
    const sessionSaved = await client.callTool({ name: 'qqbot_ui', arguments: { action: 'session', payload: {
      scope: 'c2c', target_id: 'alice', action: 'configure', settings: { prompt: 'new-private-role', model: 'fixture-model', imageMode: 'api' },
    } } });
    assert.ok(!sessionSaved.isError, JSON.stringify(sessionSaved));
    const updated = await pollStatus(initial.revision);
    assert.notEqual(updated.revision, initial.revision);
    assert.equal(updated.sessions.find(item => item.peerId === 'alice').imageSettings.mode, 'api');
    assert.equal(sessionSaved.structuredContent.sessions.find((item) => item.peerId === 'alice').prompt, 'new-private-role');
    assert.equal(sessionSaved.structuredContent.sessions.find((item) => item.peerId === 'alice').imageSettings.mode, 'api');
    assert.equal(sessionSaved.structuredContent.sessions.find((item) => item.peerId === 'team').imageSettings.mode, 'codex');
    assert.equal(sessionSaved.structuredContent.sessions.find((item) => item.peerId === 'team').prompt, 'group-role');
    const renamed = await client.callTool({ name: 'qqbot_ui', arguments: { action: 'session', payload: { scope: 'c2c', target_id: 'alice', action: 'rename', name: '  工作助手  ' } } });
    assert.ok(!renamed.isError, JSON.stringify(renamed));
    assert.equal(renamed.structuredContent.sessions.find((item) => item.peerId === 'alice').name, '工作助手');
    const savedAlias = JSON.parse(await readFile(join(directory, 'sessions.json'), 'utf8'))['saved-app:c2c:alice'];
    assert.equal(savedAlias.name, '工作助手'); assert.equal(savedAlias.threadId, 'history-thread'); assert.equal(savedAlias.prompt, 'new-private-role');
    const history = await client.callTool({ name: 'qqbot_ui', arguments: { action: 'session', payload: { scope: 'c2c', target_id: 'alice', action: 'history' } } });
    assert.ok(!history.isError, JSON.stringify(history));
    assert.equal(history.structuredContent.messages.length, 60);
    assert.equal(history.structuredContent.messages[0].text, 'history question 1');
    assert.ok(!JSON.stringify(history.structuredContent.messages).includes('must-not-display'));
    assert.equal(history.structuredContent.activities.filter(item => item.kind === 'reasoning').length, 30);
    assert.equal(history.structuredContent.activities.find(item => item.id === 'question-cancelled').status, 'interrupted');
    assert.equal(history.structuredContent.activities.find(item => item.id === 'question-error').status, 'failed');
    assert.ok(history.structuredContent.activities.some(item => item.detail.includes('历史公开摘要')));
    assert.doesNotMatch(JSON.stringify(history.structuredContent), /must-not-display/, 'historical reasoning only exposes public summary fields');
    const older = await client.callTool({ name: 'qqbot_ui', arguments: { action: 'session', payload: { scope: 'c2c', target_id: 'alice', action: 'history', cursor: history.structuredContent.nextCursor } } });
    assert.equal(history.structuredContent.activities.find(a => a.kind === 'turnStatus' && a.turnId === 'history-turn-30').durationMs, 30350);
    assert.equal(older.structuredContent.activities.find(a => a.kind === 'turnStatus').durationMs, 350);
    assert.equal(older.structuredContent.messages[0].text, 'history question 0');
    const otherHistory = await client.callTool({ name: 'qqbot_ui', arguments: { action: 'session', payload: { scope: 'group', target_id: 'team', action: 'history' } } });
    assert.deepEqual(otherHistory.structuredContent.messages, []);
    const rejected = await fetch(base + '/api/configure', { method: 'POST', headers: { cookie, origin: 'https://unrelated.example' }, body: '{}' });
    assert.equal(rejected.status, 403);
    const saved = await client.callTool({ name: 'qqbot_configure', arguments: { changes: { directPrompt: 'x'.repeat(6000), access: { c2cAllow: ['alice'] },
      imageGeneration: { imageOnly: true } } } });
    assert.ok(!saved.isError, JSON.stringify(saved));
    assert.equal(store.read().imageGeneration.imageOnly, true);
    assert.equal(store.read().appSecret, 'super-secret-fixture');
    assert.equal(store.read().directPrompt.length, 6000);
    assert.equal((await callService('status', {}, directory)).config.access.c2cAllow[0], 'alice');
    const unicodePrompt = '中文🐾'.repeat(10000);
    const { createConnection } = await import('node:net');
    await new Promise((resolve, reject) => {
      const socket = createConnection(serviceAddress(directory)); socket.setEncoding('utf8');
      let response = ''; socket.on('error', reject);
      socket.on('connect', async () => {
        const payload = Buffer.from(JSON.stringify({ method: 'configure', params: { directPrompt: unicodePrompt } }) + '\n');
        const split = payload.indexOf(Buffer.from('中')) + 1;
        socket.write(payload.subarray(0, split));
        await new Promise(done => setTimeout(done, 10)); socket.write(payload.subarray(split));
      });
      socket.on('data', part => { response += part; });
      socket.on('end', () => { try { const result = JSON.parse(response); if (result.error) reject(new Error(result.error)); else resolve(); } catch (error) { reject(error); } });
    });
    assert.equal(store.read().directPrompt, unicodePrompt, 'fragmented incoming UTF-8 preserves Chinese text and emoji');
    assert.equal((await callService('status', {}, directory)).config.directPrompt, unicodePrompt, 'long outgoing responses preserve multibyte text at transport chunk boundaries');
    const httpPrompt = '网页任务🙂'.repeat(9000);
    const { request: httpRequest } = await import('node:http');
    await new Promise((resolve, reject) => {
      const request = httpRequest(base + '/api/configure', { method: 'POST', headers: { cookie, origin: base } }, response => {
        response.resume(); response.on('end', () => response.statusCode === 200 ? resolve() : reject(new Error(`HTTP ${response.statusCode}`)));
      });
      request.on('error', reject);
      const payload = Buffer.from(JSON.stringify({ directPrompt: httpPrompt }));
      const split = payload.indexOf(Buffer.from('网')) + 1;
      request.write(payload.subarray(0, split)); setTimeout(() => request.end(payload.subarray(split)), 10);
    });
    assert.equal(store.read().directPrompt, httpPrompt, 'browser fallback preserves fragmented Chinese task text');
    await callService('configure', { directPrompt: 'x'.repeat(6000) }, directory);
    const models = await client.callTool({ name: 'qqbot_models', arguments: {} });
    assert.equal(JSON.parse(models.content[0].text).data[0].model, 'fixture-model');
    const runtimeConfig = await readFile(join(directory, 'codex-home', 'config.toml'), 'utf8');
    assert.equal(runtimeConfig, desktopConfig.replace('disable_response_storage = true\n', '').replace('[features]\nrmcp_client = true\nmemories', '[features]\nmemories'), 'only removed settings are excluded; instruction text, providers and tools retain their configuration');
    assert.equal(await readFile(desktopConfigPath, 'utf8'), desktopConfig, 'the desktop configuration stays unchanged');
    assert.deepEqual(JSON.parse(await readFile(botAuthPath, 'utf8')), desktopLogin, 'a refreshed desktop login replaces the stale same-account copy');
    const newerBotLogin = login('fixture-account', '2026-10-29T00:00:00Z', 'newer-bot-token');
    await writeFile(botAuthPath, JSON.stringify(newerBotLogin));
    await client.callTool({ name: 'qqbot_models', arguments: {} });
    assert.deepEqual(JSON.parse(await readFile(botAuthPath, 'utf8')), newerBotLogin, 'newer bot credentials are retained');
    await writeFile(desktopAuthPath, JSON.stringify(login('different-account', '2026-10-30T00:00:00Z', 'different-account-token')));
    await client.callTool({ name: 'qqbot_models', arguments: {} });
    assert.deepEqual(JSON.parse(await readFile(botAuthPath, 'utf8')), newerBotLogin, 'an independently selected bot account is retained');
    const catalog = await client.callTool({ name: 'qqbot_ui', arguments: { action: 'catalog' } });
    assert.ok(catalog.structuredContent.providers.some((provider) => provider.id === 'fixture'));
    const shutdown = () => callService('shutdown', {}, directory).catch(error => {
      if (!error.message.includes('已关闭连接')) throw error;
    });
    await shutdown();
    await client.close();
    // A fresh MCP initialization must connect without any qqbot_start call.
    const startupClients = [];
    const requests = [];
    let gatewayBase;
    let connections = 0;
    let resumes = 0;
    let gateway;
    let gatewayGate;
    const http = createServer(async (request, response) => {
      let body = ''; for await (const chunk of request) body += chunk;
      requests.push(request.url);
      response.setHeader('content-type', 'application/json');
      if (request.url === '/app/getAppAccessToken') response.end(JSON.stringify({ access_token: 'startup-fixture-token', expires_in: '7200' }));
      else if (request.url === '/gateway') {
        await gatewayGate;
        response.end(JSON.stringify({ url: gatewayBase.replace('http:', 'ws:') + '/ws' }));
      }
      else { response.statusCode = 404; response.end('{}'); }
    });
    const sockets = new WebSocketServer({ server: http });
    sockets.on('connection', socket => {
      gateway = socket;
      connections++;
      socket.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 60000 } }));
      socket.on('message', raw => {
        const frame = JSON.parse(raw);
        if (frame.op === 2) socket.send(JSON.stringify({ op: 0, s: 1, t: 'READY', d: { session_id: 'startup-fixture', user: { id: 'bot' } } }));
        if (frame.op === 6) {
          resumes++;
          socket.send(JSON.stringify({ op: 0, s: 2, t: 'RESUMED', d: {} }));
        }
        if (frame.op === 1) socket.send(JSON.stringify({ op: 11, d: null }));
      });
    });
    await new Promise(resolve => http.listen(0, '127.0.0.1', resolve));
    gatewayBase = `http://127.0.0.1:${http.address().port}`;
    const connect = async (child = false) => {
      const peer = new Client({ name: 'startup-fixture', version: '1.0.0' });
      startupClients.push(peer);
      await peer.connect(new StdioClientTransport({ command: process.execPath, args: [resolve('dist/cli.js'), 'mcp'],
        env: { ...process.env, QQBOT_DATA_DIR: directory, QQBOT_BASE_URL: gatewayBase, QQBOT_TOKEN_BASE_URL: gatewayBase, QQBOT_BRIDGE_CHILD: child ? '1' : '0',
          CODEX_APP_TOOLS_PIPE_PATH: 'fixture-restarted-desktop-pipe', CODEX_THREAD_ID: '', CODEX_SESSION_ID: '' }, stderr: 'pipe' }));
      return peer;
    };
    const waitForState = async (predicate) => {
      const deadline = Date.now() + 10000;
      while (true) {
        const state = await callService('status', {}, directory).catch(error => {
          if (['ENOENT', 'ECONNREFUSED'].includes(error.code)) return undefined;
          if (error.message.includes('已关闭连接')) return null;
          throw error;
        });
        if (predicate(state)) return state;
        if (Date.now() > deadline) throw new Error('Timed out waiting for auto-start state');
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    };
    try {
      await waitForState(state => state === undefined);
      store.update({ autoStart: true });
      const startupLogOffset = (await readFile(join(directory, 'runtime.log'), 'utf8')).length;
      const [primary, secondary] = await Promise.all([connect(), connect()]);
      const online = await waitForState(state => state?.connected);
      assert.equal(online.config.autoStart, true);
      const attachment = JSON.parse(await readFile(join(directory, 'desktop-attachment.json'), 'utf8'));
      assert.equal(attachment.pipePath, 'fixture-restarted-desktop-pipe');
      assert.equal(attachment.threadId, 'mcp-parent-thread', 'startup refreshes the desktop pipe before a caller turn exists');
      assert.equal(connections, 1);
      const shared = await secondary.callTool({ name: 'qqbot_status', arguments: {} });
      assert.equal(shared.structuredContent.connected, true);
      assert.equal(connections, 1, 'multiple MCP instances reuse the live QQ connection');
      await promisify(execFile)(process.execPath, [resolve('dist/cli.js'), 'daemon'], {
        env: { ...process.env, QQBOT_DATA_DIR: directory }, windowsHide: true, timeout: 5000,
      });
      const startupLog = (await readFile(join(directory, 'runtime.log'), 'utf8')).slice(startupLogOffset);
      assert.doesNotMatch(startupLog, /EADDRINUSE|自动启动失败/, 'concurrent daemon launch is a successful reuse, not an error');
      assert.equal(startupLog.match(/QQ 后台服务已启动/g)?.length, 1);
      assert.match(startupLog, /^\d{4}-\d{2}-\d{2}T\S+ \[INFO\] \[qqbot\] QQ 后台服务已启动/m, 'runtime diagnostics include a timestamp and severity');
      let releaseGateway;
      gatewayGate = new Promise(resolve => { releaseGateway = resolve; });
      try {
        gateway.send(JSON.stringify({ op: 7, d: null }));
        const reconnecting = await waitForState(state => state?.running && !state.connected);
        assert.equal(reconnecting.reconnecting, true);
        const duringReconnect = await secondary.callTool({ name: 'qqbot_start', arguments: {} });
        assert.equal(duringReconnect.structuredContent.reconnecting, true, 'starting while the SDK reconnects keeps the same bridge');
        assert.equal(connections, 1);
      } finally { releaseGateway(); }
      const resumed = await waitForState(state => state?.connected);
      assert.equal(resumed.reconnecting, false);
      assert.equal(resumes, 1, 'the existing gateway session resumes without starting a fresh bridge');
      await new Promise(resolve => setTimeout(resolve, 100));
      await primary.callTool({ name: 'qqbot_stop', arguments: {} });
      const stopped = await secondary.callTool({ name: 'qqbot_status', arguments: {} });
      assert.equal(stopped.structuredContent.running, false, 'status refresh does not restart a manually stopped bot');
      await shutdown();
      await waitForState(state => state === undefined);
      const child = await connect(true);
      assert.deepEqual((await child.listTools()).tools.map(tool => tool.name), ['qqbot_status']);
      const dormant = await child.callTool({ name: 'qqbot_status', arguments: {} });
      assert.equal(dormant.structuredContent.running, false);
      await assert.rejects(callService('status', {}, directory), error => ['ENOENT', 'ECONNREFUSED'].includes(error.code));
      store.update({ appId: '', appSecret: '' });
      const unbound = await connect();
      const unboundStatus = await unbound.callTool({ name: 'qqbot_status', arguments: {} });
      assert.equal(unboundStatus.structuredContent.config.credentialsConfigured, false);
      await assert.rejects(callService('status', {}, directory), error => ['ENOENT', 'ECONNREFUSED'].includes(error.code));
      assert.equal(connections, 2, 'child and unbound instances never connect');
      assert.ok(!requests.some(path => /messages|files/.test(path)), 'startup sends no QQ messages or files');
    } finally {
      for (const peer of startupClients) await peer.close();
      await callService('shutdown', {}, directory).catch(() => {});
      for (const socket of sockets.clients) socket.terminate();
      await new Promise(resolve => sockets.close(resolve));
      http.closeAllConnections();
      await new Promise(resolve => http.close(resolve));
    }
  } finally {
    await client.close();
    await callService('shutdown', {}, directory).catch(() => {});
  }
});
