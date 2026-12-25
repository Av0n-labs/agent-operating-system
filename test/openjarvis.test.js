import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { OpenJarvisBridge } from '../src/openjarvis.js';
import { createOrchestratorServer } from '../src/app.js';

function makeTempDirs() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-oj-test-'));
  const dataDir = path.join(root, 'data');
  const reposDir = path.join(root, 'repos');
  const appsDir = path.join(root, 'apps');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(reposDir, { recursive: true });
  fs.mkdirSync(appsDir, { recursive: true });
  return { root, dataDir, reposDir, appsDir };
}

function createMockOpenJarvisFetch() {
  const memoryItems = [];
  const agents = [];
  return async (url, options = {}) => {
    const u = new URL(url);
    const pathname = u.pathname;
    const method = (options.method || 'GET').toUpperCase();
    const body = options.body && typeof options.body === 'string' ? JSON.parse(options.body) : {};

    const jsonRes = (obj, status = 200) =>
      new Response(JSON.stringify(obj), {
        status,
        headers: { 'Content-Type': 'application/json' },
      });

    if (pathname === '/health') return jsonRes({ status: 'ok' });
    if (pathname === '/v1/info') {
      return jsonRes({ version: '1.0.5', engine: 'ollama', model: 'qwen3:0.6b', agent: 'simple' });
    }
    if (pathname === '/v1/memory/stats') {
      return jsonRes({ entries: memoryItems.length, backend: 'sqlite' });
    }
    if (pathname === '/v1/memory/config') {
      return jsonRes({ backend_type: 'sqlite', available: true, context_top_k: 5 });
    }
    if (pathname === '/v1/memory/store' && method === 'POST') {
      memoryItems.push({ content: body.content, metadata: body.metadata || {} });
      return jsonRes({ status: 'stored' });
    }
    if (pathname === '/v1/memory/search' && method === 'POST') {
      const words = String(body.query || '').toLowerCase().split(/\s+/).filter((w) => w.length > 2);
      const results = memoryItems
        .filter((m) => words.some((w) => m.content.toLowerCase().includes(w)))
        .map((m) => ({ content: m.content, score: 0.95, metadata: m.metadata }));
      return jsonRes({ results });
    }
    if (pathname === '/v1/speech/health') return jsonRes({ available: true, backend: 'faster-whisper' });
    if (pathname === '/v1/speech/tts/health') return jsonRes({ available: true, backend: 'kokoro' });
    if (pathname === '/v1/speech/synthesize' && method === 'POST') {
      return new Response(Buffer.from('RIFF_MOCK_WAV'), {
        status: 200,
        headers: { 'Content-Type': 'audio/wav' },
      });
    }
    if (pathname === '/v1/chat/completions' && method === 'POST') {
      const userMsg = body.messages?.[body.messages.length - 1]?.content || '';
      return jsonRes({
        id: 'chatcmpl-oj-1',
        model: body.model || 'qwen3:0.6b',
        choices: [{ message: { role: 'assistant', content: `OpenJarvis(${body.agent || 'simple'}): ${userMsg}` } }],
        usage: { total_tokens: 42 },
      });
    }
    if (pathname === '/research' && method === 'POST') {
      return jsonRes({ report: `Deep Research synthesis for: ${body.query}`, sources: ['local', 'web'] });
    }
    if (pathname === '/v1/models') {
      return jsonRes({ data: [{ id: 'qwen3:0.6b', owned_by: 'ollama' }] });
    }
    if (pathname === '/v1/recommended-model') {
      return jsonRes({ model: 'qwen3:0.6b', reason: 'Optimal for local RAM' });
    }
    if (pathname === '/v1/telemetry/stats') return jsonRes({ total_requests: 3, total_tokens: 120 });
    if (pathname === '/v1/telemetry/energy') return jsonRes({ total_energy_j: 14.2, avg_power_w: 5.1 });
    if (pathname === '/v1/savings') return jsonRes({ total_calls: 3, total_tokens: 120, dollar_savings: 0.0012 });
    if (pathname === '/v1/budget') return jsonRes({ limits: { max_tokens_per_day: null, max_requests_per_hour: null } });
    if (pathname === '/v1/managed-agents' && method === 'GET') return jsonRes({ agents });
    if (pathname === '/v1/managed-agents' && method === 'POST') {
      const ag = { id: `ag-${agents.length + 1}`, name: body.name, agent_type: body.agent_type || 'simple', status: 'idle' };
      agents.push(ag);
      return jsonRes(ag, 201);
    }
    if (pathname === '/v1/templates') return jsonRes({ templates: [{ id: 'deep_research', name: 'Deep Research' }] });
    if (pathname === '/v1/agents') return jsonRes({ registered: [{ key: 'simple', class: 'SimpleAgent' }] });
    if (pathname === '/v1/traces') return jsonRes({ traces: [] });
    if (pathname === '/v1/learning/stats') return jsonRes({ episodes: 0 });
    if (pathname === '/v1/learning/policy') return jsonRes({ policy: 'bandit' });
    if (pathname === '/v1/feedback/stats') return jsonRes({ total: 0 });
    if (pathname === '/v1/optimize/runs') return jsonRes({ runs: [] });
    if (pathname === '/v1/tools') return jsonRes({ tools: [{ name: 'web_search' }] });
    if (pathname === '/v1/skills') return jsonRes({ skills: [] });
    if (pathname === '/v1/connectors') return jsonRes({ connectors: [] });
    if (pathname === '/v1/channels') return jsonRes({ channels: ['webchat'] });
    if (pathname === '/v1/channels/status') return jsonRes({ active: 0 });
    if (pathname === '/v1/digest') return jsonRes({ summary: 'Morning briefing ready.' });
    if (pathname === '/v1/digest/history') return jsonRes({ history: [] });
    if (pathname === '/v1/security/scan') return jsonRes({ findings: [], clean: true });
    if (pathname === '/v1/approvals/pending') return jsonRes({ pending: [] });

    return jsonRes({ detail: `Unhandled mock path: ${pathname}` }, 404);
  };
}

test('OpenJarvisBridge probes status, routes chat/research/memory/speech, and guards CLI subcommands', async () => {
  const dirs = makeTempDirs();
  try {
    const bridge = new OpenJarvisBridge({
      dataDir: dirs.dataDir,
      fetchImpl: createMockOpenJarvisFetch(),
      autoStart: false,
    });

    const status = await bridge.probeStatus();
    assert.equal(status.online, true);
    assert.equal(status.version, '1.0.5');
    assert.equal(status.model, 'qwen3:0.6b');
    assert.equal(status.rustReady, true);
    assert.equal(status.speechReady, true);
    assert.equal(status.ttsReady, true);

    await bridge.storeMemory({ content: 'SHADOW OS integrates OpenJarvis SQLite FTS5 memory' });
    const search = await bridge.searchMemory({ query: 'SQLite' });
    assert.equal(search.results.length, 1);

    const chatRes = await bridge.chat({ prompt: 'Hello OpenJarvis', agent: 'react' });
    assert.equal(chatRes.transport, 'openjarvis-http');
    assert.match(chatRes.output, /OpenJarvis\(react\): Hello OpenJarvis/);

    const researchRes = await bridge.deepResearch({ query: 'Local AI efficiency' });
    assert.match(researchRes.report, /Deep Research synthesis/);

    const ttsRes = await bridge.synthesizeSpeech({ text: 'Systems nominal' });
    assert.equal(ttsRes.engine, 'openjarvis-tts');
    assert.equal(Buffer.from(ttsRes.audioBase64, 'base64').toString('utf8'), 'RIFF_MOCK_WAV');

    await assert.rejects(
      () => bridge.runCli(['rm', '-rf', '/']),
      (err) => err.statusCode === 400 && /Disallowed OpenJarvis CLI/i.test(err.message)
    );
  } finally {
    fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});

test('Orchestrator routes openjarvis / oj-react / oj-research targets and exposes full OpenJarvis state', async () => {
  const dirs = makeTempDirs();
  const mockFetch = createMockOpenJarvisFetch();
  const bridge = new OpenJarvisBridge({
    dataDir: dirs.dataDir,
    fetchImpl: mockFetch,
    autoStart: false,
  });

  const { server, orchestrator } = await createOrchestratorServer({
    ...dirs,
    fetchImpl: mockFetch,
    openJarvisBridge: bridge,
    enableOpenJarvisDaemon: false,
  });

  try {
    await orchestrator.openJarvis.storeMemory({ content: 'Arc reactor telemetry nominal at 42W' });

    const chatDispatch = await orchestrator.dispatchViaRouter({
      prompt: 'Check reactor telemetry',
      target: 'oj-react',
    });
    assert.equal(chatDispatch.decision.target, 'oj-react');
    assert.equal(chatDispatch.result.transport, 'openjarvis-http');
    assert.match(chatDispatch.result.output, /OpenJarvis Memory Context/);
    assert.match(chatDispatch.result.output, /Arc reactor telemetry nominal/);

    const researchDispatch = await orchestrator.dispatchViaRouter({
      prompt: 'Compare local MLX vs Ollama',
      target: 'oj-research',
    });
    assert.equal(researchDispatch.decision.target, 'oj-research');
    assert.equal(researchDispatch.result.transport, 'openjarvis-deep-research');
    assert.match(researchDispatch.result.output, /Deep Research synthesis/);

    const tts = await orchestrator.agentManager.synthesizeSpeech({
      text: 'Voice check',
      engine: 'local',
      capabilities: orchestrator.getCapabilities(),
    });
    assert.equal(tts.engine, 'openjarvis-tts');

    const publicState = orchestrator.getPublicState();
    assert.equal(publicState.openjarvis.online, true);
    assert.equal(publicState.runtimeInfo.openjarvisOnline, true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});
