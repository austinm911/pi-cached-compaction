import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// [cass: helpful b-ms6t6ppm-7pl0e4] Use a fresh runtime/process so loaded extension state cannot mask the fix.
const phase = process.argv[2];
if (!phase) {
  for (const scenario of ['resume', 'resume-route', 'resume-retention', 'resume-thinking', 'resume-headers', 'resume-presend-route']) {
    const dir = mkdtempSync(join(tmpdir(), 'cached-compaction-integration-'));
    for (const step of ['capture', scenario]) {
      const result = spawnSync(process.execPath, [...process.execArgv, fileURLToPath(import.meta.url), step, dir], { encoding: 'utf8', timeout: 30000 });
      process.stdout.write(result.stdout ?? '');
      process.stderr.write(result.stderr ?? '');
      assert.equal(result.status, 0, `${step} process failed`);
    }
    rmSync(dir, { recursive: true });
  }
  console.log('PASS actual Pi SDK: successful request checkpoint survives process restart and manual compaction uses the verified cached path. Synthetic provider transport, no network.');
  process.exit(0);
}
const dir = process.argv[3];
process.env.PI_CODING_AGENT_DIR = join(dir, 'agent');
process.env.PI_CACHE_RETENTION = 'long';
delete process.env.PI_CACHED_COMPACTION_RETENTION;
delete process.env.T3_MCP_URL;
delete process.env.T3_MCP_BEARER_TOKEN;
mkdirSync(process.env.PI_CODING_AGENT_DIR, { recursive: true });
const { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } = await import('@earendil-works/pi-coding-agent');
const { streamSimple } = await import('@earendil-works/pi-ai/compat');
const { default: extension } = await import('../index.ts');
const runtime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, modelsStorePath: join(dir, 'models-store.json'), refreshOnCreate: false });
let sends = 0;
let guardedSends = 0;
const text = phase.startsWith('resume') ? '## Goal\nContinue the offline fixture.\n## Progress\nThe earlier fixture turns completed.' : 'Fixture response. '.repeat(40);
const fixtureStream = (model, context, options) => {
  if (phase === 'resume-presend-route') model.baseUrl = 'https://different-account-route.invalid';
  return streamSimple(model, context, { ...options, apiKey: 'offline-fixture', fetch: async () => {
  sends++;
  if (options.onPayload) guardedSends++;
  const data = [
    { type: 'message_start', message: { id: `fixture-${phase}-${sends}`, type: 'message', role: 'assistant', model: model.id, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 2, output_tokens: 1, cache_read_input_tokens: 4000, cache_creation_input_tokens: 1000, cache_creation: { ephemeral_1h_input_tokens: 1000, ephemeral_5m_input_tokens: 0 } } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 100 } },
    { type: 'message_stop' },
  ].map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
  return new Response(data, { status: 200, headers: { 'content-type': 'text/event-stream' } });
} });
};
runtime.registerProvider('fixture', { api: 'anthropic-messages', baseUrl: 'https://fixture.invalid', apiKey: 'offline-fixture', streamSimple: fixtureStream,
  models: [{ id: 'fixture-model', name: 'Fixture', reasoning: true, input: ['text'], cost: { input: 1, output: 1, cacheRead: 0.1, cacheWrite: 1 }, contextWindow: 100000, maxTokens: 4096, promptCache: { short: 300, long: 3600 }, compat: { supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: true } }] });
const model = runtime.getModel('fixture', 'fixture-model');
assert.ok(model);
model.headers = { 'x-tenant-route': phase === 'resume-headers' ? 'account-b' : 'account-a' };
const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false, reserveTokens: 1024, keepRecentTokens: 150 }, retry: { enabled: false } });
const resourceLoader = new DefaultResourceLoader({ cwd: dir, agentDir: process.env.PI_CODING_AGENT_DIR, settingsManager, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true, systemPrompt: 'You are an offline integration fixture.', extensionFactories: [extension] });
await resourceLoader.reload();
const sessionManager = phase === 'capture' ? SessionManager.create(dir, join(dir, 'sessions')) : SessionManager.open(readFileSync(join(dir, 'session-path'), 'utf8'));
const { session } = await createAgentSession({ cwd: dir, agentDir: process.env.PI_CODING_AGENT_DIR, modelRuntime: runtime, model, thinkingLevel: 'off', settingsManager, sessionManager, resourceLoader, tools: [] });
const errors = [];
session.subscribe(event => { if (event.type === 'extension_error') errors.push(event); });
await session.bindExtensions({});
try {
  if (phase === 'capture') {
    for (let i = 0; i < 3; i++) await session.prompt(`Fixture turn ${i}. ${'Preserve this synthetic record. '.repeat(80)}`);
    assert.deepEqual(errors, []);
    const checkpoint = sessionManager.getBranch().findLast(entry => entry.type === 'custom' && entry.customType === 'cached-compaction-request-v1');
    assert.ok(checkpoint, 'real turn_end persisted no checkpoint');
    assert.equal(checkpoint.data.state, 'ready', JSON.stringify(checkpoint.data));
    assert.equal(JSON.stringify(checkpoint.data).includes('account-a'), false, 'route header values must not be persisted');
    assert.equal(sends, 3);
    writeFileSync(join(dir, 'session-path'), sessionManager.getSessionFile());
    console.log('capture: three actual agent turns persisted ready checkpoints');
  } else {
    if (phase === 'resume-route') model.baseUrl = 'https://different-account-route.invalid';
    if (phase === 'resume-retention') process.env.PI_CACHE_RETENTION = 'short';
    if (phase === 'resume-thinking') session.setThinkingLevel('high');
    const result = await session.compact();
    assert.ok(result.summary.includes('offline fixture'));
    const tracePath = join(process.env.PI_CODING_AGENT_DIR, 'cached-compaction.jsonl');
    const traces = readFileSync(tracePath, 'utf8').trim().split('\n').map(JSON.parse);
    const compact = traces.findLast(entry => entry.event === 'compact');
    const expected = phase === 'resume' ? 'cached' : 'fallback';
    assert.equal(compact?.outcome, expected, JSON.stringify(compact));
    assert.deepEqual(errors, []);
    assert.equal(guardedSends, expected === 'cached' ? 1 : 0, 'an ineligible cached request must not reach the transport');
    assert.equal(sends, expected === 'cached' ? 1 : 2, 'cached compaction sends once, this split-turn fixture needs two standard summaries');
    console.log(`${phase}: /compact used ${expected}, ${guardedSends} guarded sends, ${sends} total sends`);
  }
} finally { session.dispose(); }
