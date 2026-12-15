import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// A real Pi SDK session under a stub T3 MCP endpoint. The clock is moved 28.5 minutes past the
// run's end; the extension must compact from the warm 1-hour cache before T3's 30-minute unload.
// `stale` edits each request after the extension captured it, so the summary request's prefix differs, it is
// refused before it is sent, and no compaction may be announced.
// `hidden` adds a tool whose prepareLoadout hides another's declaration, as codemode's `only` mode does
// under T3: the transcript declares the hidden tool, but Pi's requests leave it out.
const dir = mkdtempSync(join(tmpdir(), 'cached-compaction-t3-unload-'));
const relationship = process.argv[2] ?? 'main';
const mcp = createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  const message = JSON.parse(body);
  if (message.id === undefined) return res.writeHead(202).end();
  const name = message.params?.name;
  const structuredContent = name === 'orchestrator_capabilities' ? { parentThreadId: 'thread-1' }
    : name === 't3_thread_read' ? { thread: { relationshipToParent: relationship === 'subagent' ? 'subagent' : null } } : undefined;
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: structuredContent ? { content: [], structuredContent } : {} }));
});
await new Promise(resolve => mcp.listen(0, '127.0.0.1', resolve));
process.env.T3_MCP_URL = `http://127.0.0.1:${mcp.address().port}/mcp`;
process.env.T3_MCP_BEARER_TOKEN = 'fixture';
process.env.PI_CODING_AGENT_DIR = join(dir, 'agent');
process.env.PI_CACHE_RETENTION = 'long';
delete process.env.PI_CACHED_COMPACTION_RETENTION;
mkdirSync(process.env.PI_CODING_AGENT_DIR, { recursive: true });
writeFileSync(join(process.env.PI_CODING_AGENT_DIR, 'settings.json'), JSON.stringify({ cachedCompaction: { t3UnloadMinContextTokens: 1000 } }));

const { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } = await import('@earendil-works/pi-coding-agent');
const { streamSimple } = await import('@earendil-works/pi-ai/compat');
const { default: extension } = await import('../index.ts');
const { Type } = await import('@earendil-works/pi-ai');
const tool = (name, rest = {}) => ({ name, label: name, description: `The ${name} fixture tool.`, parameters: Type.Object({}),
  execute: async () => ({ content: [{ type: 'text', text: name }], details: {} }), ...rest });
const editing = pi => pi.on('context_with_system', event => ({
  messages: event.messages.map(message => message.role === 'user' ? { ...message, content: `${JSON.stringify(message.content)} edited in flight` } : message),
}));
const hiding = pi => {
  pi.registerTool(tool('preview_dialog'));
  pi.registerTool(tool('scripts', { prepareLoadout: () => ({ hiddenDeclarations: ['preview_dialog'] }) }));
};
const runtime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, modelsStorePath: join(dir, 'models-store.json'), refreshOnCreate: false });
let sends = 0;
const declared = [];
const fixtureStream = (model, context, options) => streamSimple(model, context, { ...options, apiKey: 'offline-fixture', fetch: async (_url, init) => {
  sends++;
  declared.push(JSON.parse(init.body).tools?.map(entry => entry.name));
  const text = sends > 3 ? '## Goal\nContinue the offline fixture.\n## Progress\nThe earlier fixture turns completed.' : 'Fixture response. '.repeat(40);
  const data = [
    { type: 'message_start', message: { id: `fixture-${sends}`, type: 'message', role: 'assistant', model: model.id, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 2, output_tokens: 1, cache_read_input_tokens: 4000, cache_creation_input_tokens: 1000, cache_creation: { ephemeral_1h_input_tokens: 1000, ephemeral_5m_input_tokens: 0 } } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 100 } },
    { type: 'message_stop' },
  ].map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
  return new Response(data, { status: 200, headers: { 'content-type': 'text/event-stream' } });
} });
runtime.registerProvider('fixture', { api: 'anthropic-messages', baseUrl: 'https://fixture.invalid', apiKey: 'offline-fixture', streamSimple: fixtureStream,
  models: [{ id: 'fixture-model', name: 'Fixture', reasoning: true, input: ['text'], cost: { input: 1, output: 1, cacheRead: 0.1, cacheWrite: 1 }, contextWindow: 100000, maxTokens: 4096, promptCache: { short: 300, long: 3600 }, compat: { supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: true } }] });
const model = runtime.getModel('fixture', 'fixture-model');
const settingsManager = SettingsManager.inMemory({ compaction: { enabled: true, reserveTokens: 1024, keepRecentTokens: 150 }, retry: { enabled: false } });
const resourceLoader = new DefaultResourceLoader({ cwd: dir, agentDir: process.env.PI_CODING_AGENT_DIR, settingsManager, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true, systemPrompt: 'You are an offline integration fixture.', extensionFactories: relationship === 'hidden' ? [hiding, extension] : relationship === 'stale' ? [extension, editing] : [extension] });
await resourceLoader.reload();
const sessionManager = SessionManager.create(dir, join(dir, 'sessions'));
const { session } = await createAgentSession({ cwd: dir, agentDir: process.env.PI_CODING_AGENT_DIR, modelRuntime: runtime, model, thinkingLevel: 'off', settingsManager, sessionManager, resourceLoader, tools: relationship === 'hidden' ? ['scripts', 'preview_dialog'] : [] });
const errors = [];
session.subscribe(event => { if (event.type === 'extension_error') errors.push(event); });
const notices = [];
// Pi copies the UI context's own methods, so each one the extension calls is listed; notify records what the user sees.
const uiContext = { notify: (message, type) => notices.push(`${type}: ${message}`), setStatus: () => {}, theme: { fg: (_color, text) => text } };
await session.bindExtensions({ uiContext, onError: error => errors.push(error) });
const tracePath = join(process.env.PI_CODING_AGENT_DIR, 'cached-compaction.jsonl');
const traces = () => existsSync(tracePath) ? readFileSync(tracePath, 'utf8').trim().split('\n').map(JSON.parse) : [];
const realNow = Date.now;
try {
  for (let i = 0; i < 3; i++) await session.prompt(`Fixture turn ${i}. ${'Preserve this synthetic record. '.repeat(80)}`);
  assert.equal(sends, 3);
  // Before the deadline nothing happens.
  await new Promise(resolve => setTimeout(resolve, 1500));
  assert.equal(traces().filter(entry => entry.event === 'expiry').length, 0);
  const offset = 28.5 * 60_000;
  Date.now = () => realNow() + offset;
  const deadline = realNow() + 10_000;
  while (realNow() < deadline && !traces().some(entry => entry.event === 'result' || (entry.event === 'expiry' && entry.action === 'skip'))) {
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  const expiry = traces().find(entry => entry.event === 'expiry');
  if (relationship === 'stale') {
    const compact = traces().find(entry => entry.event === 'compact');
    assert.equal(compact?.outcome, 'cancelled', JSON.stringify(compact));
    assert.equal(sends, 3, 'the refused summary request was never sent');
    assert.equal(notices.length, 1, JSON.stringify(notices));
    assert.match(notices[0], /^warning: Couldn't compact from the warm cache: message 0 differs\. /, 'a refused compaction says why, and never that it is compacting');
    console.log(`stale: cancelled before sending, notice: ${notices[0]}`);
  } else if (relationship === 'subagent') {
    assert.equal(expiry, undefined, 'a subagent must not compact at the T3 deadline');
    console.log('subagent: no compaction at the T3 unload deadline');
  } else {
    assert.equal(expiry?.action, 'compact', JSON.stringify(expiry));
    assert.ok(expiry.t3UnloadInSeconds > 0 && expiry.t3UnloadInSeconds <= 120, JSON.stringify(expiry));
    assert.ok(expiry.secondsLeft > 30 * 60, 'the 1-hour cache still has more than 30 minutes left');
    const compact = traces().find(entry => entry.event === 'compact');
    assert.equal(compact?.trigger, 'expiry');
    assert.equal(compact?.outcome, 'cached', JSON.stringify(compact));
    assert.equal(sends, 4, 'one cached summary request after the three turns');
    assert.ok(traces().some(entry => entry.event === 'result'));
    assert.equal(notices.length, 2, JSON.stringify(notices));
    assert.match(notices[0], /^info: T3 Code stops this idle thread in \d+s, before its cache expires\. Compacting 5k tokens now/);
    assert.match(notices[1], /^info: Compacted 5k tokens from the warm cache in \d+s, \d+% read from cache, \$[\d.]+\.$/);
    if (relationship === 'hidden') {
      assert.ok(session.getActiveToolNames().includes('preview_dialog'), 'the hidden tool stays active');
      assert.ok(declared.length > 0 && declared.every(names => names?.includes('scripts') && !names.includes('preview_dialog')), JSON.stringify(declared));
    }
    console.log(`${relationship}: ${notices[1]}`);
    console.log(`${relationship}: compacted from the warm cache ${expiry.t3UnloadInSeconds}s before T3's unload, ${Math.round(expiry.secondsLeft / 60)} min of cache left`);
  }
  assert.deepEqual(errors, []);
} finally {
  Date.now = realNow;
  session.dispose();
  mcp.close();
  rmSync(dir, { recursive: true });
}
