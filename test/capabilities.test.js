import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDefaultCapabilities, routeWithJ } from '../src/capabilities.js';
import { readObsidianNote, saveObsidianNote, scanObsidianVault } from '../src/obsidian.js';
import { createOrchestratorServer } from '../src/app.js';

test('J Model Router routes cost-saver to ASMOSS, code to Claude Code, and falls back when rate-limited', () => {
  const caps = createDefaultCapabilities();
  const bots = [
    { id: 'claude', status: 'online', model: 'claude-sonnet-4-20250514' },
    { id: 'muse', status: 'online', model: 'llama3.2:latest' },
    { id: 'gpt', status: 'online', model: 'gpt-4o-mini' },
    { id: 'grok', status: 'online', model: 'grok-3-mini' },
    { id: 'gemini', status: 'online', model: 'gemini-2.5-flash' },
  ];

  // Cost-saver default -> ASMOSS local model
  const d1 = routeWithJ({ prompt: 'Summarize our release notes concisely', capabilities: caps, bots });
  assert.equal(d1.target, 'asmoss');
  assert.equal(d1.isLocal, true);

  // Code rule -> Claude Code primary backend
  const d2 = routeWithJ({ prompt: 'Refactor the git worktree patch handler', capabilities: caps, bots });
  assert.equal(d2.target, 'claude');
  assert.equal(d2.backend, 'claude-code');

  // Local-only policy overrides code rule -> strictly ASMOSS
  caps.router.policy = 'local-only';
  const d3 = routeWithJ({ prompt: 'Refactor the git worktree patch handler', capabilities: caps, bots });
  assert.equal(d3.target, 'asmoss');
  assert.equal(d3.isLocal, true);

  // Claude-first falls back to ASMOSS/Cortex when Claude is rate-limited
  caps.router.policy = 'claude-first';
  bots[0].status = 'rate_limited';
  const d4 = routeWithJ({ prompt: 'Hello world', capabilities: caps, bots });
  assert.equal(d4.target, 'asmoss');
});

test('Obsidian integration writes, scans, reads, and blocks path traversal', () => {
  const tmpVault = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-obsidian-'));
  try {
    const saved = saveObsidianNote(tmpVault, {
      folder: 'SHADOW-OS',
      title: 'Architecture Plan',
      content: 'Use ASMOSS locally via Cortex and Claude Code for deep edits.',
      tags: ['shadow-os', 'asmoss'],
    });
    assert.equal(saved.ok, true);
    assert.match(saved.path, /SHADOW-OS\/Architecture Plan\.md/);
    assert.ok(saved.obsidianUri.startsWith('obsidian://open?vault='));

    const scan = scanObsidianVault(tmpVault, { query: 'ASMOSS' });
    assert.equal(scan.ok, true);
    assert.equal(scan.notes.length, 1);
    assert.equal(scan.notes[0].name, 'Architecture Plan');

    const note = readObsidianNote(tmpVault, scan.notes[0].path);
    assert.match(note.content, /Use ASMOSS locally via Cortex/);

    assert.throws(
      () => readObsidianNote(tmpVault, '../../etc/passwd'),
      /traversal rejected/i
    );
  } finally {
    fs.rmSync(tmpVault, { recursive: true, force: true });
  }
});

test('Orchestrator supports Cortex/ASMOSS dispatch, J routing stats, masked capability secrets, Obsidian context, and OpenAI Live Voice session', async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-cap-orch-'));
  const dataDir = path.join(tmpRoot, 'data');
  const reposDir = path.join(tmpRoot, 'repos');
  const appsDir = path.join(tmpRoot, 'apps');
  const vaultDir = path.join(tmpRoot, 'vault');

  const fetchCalls = [];
  const mockFetch = async (url, opts = {}) => {
    const u = String(url);
    fetchCalls.push({ url: u, method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : null });

    if (u.endsWith('/v1/models')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ data: [{ id: 'asmoss' }] }),
      };
    }
    if (u.endsWith('/v1/chat/completions')) {
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            choices: [{ message: { content: 'ASMOSS via Cortex secondary backend: OK' } }],
            usage: { total_tokens: 120 },
          }),
      };
    }
    if (u.endsWith('/v1/realtime/sessions')) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ id: 'sess_123', client_secret: { value: 'ek_test_secret' } }),
      };
    }
    return { ok: false, status: 404, text: async () => 'not found', json: async () => ({}) };
  };

  const { server, orchestrator } = await createOrchestratorServer({
    dataDir,
    reposDir,
    appsDir,
    fetchImpl: mockFetch,
    execFileImpl: (_cmd, _args, _opts, cb) => {
      const callback = typeof _opts === 'function' ? _opts : cb;
      if (callback) callback(new Error('CLI disabled in unit test'), '', '');
    },
  });

  t.after(() => {
    server.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  // Update capabilities with Obsidian vault, Cortex secret, OpenAI voice secret, and customization
  const updated = await orchestrator.updateCapabilities({
    cortexApiKey: 'cx-secret-key-9999',
    openaiVoiceApiKey: 'sk-voice-secret-8888',
    obsidian: { vaultPath: vaultDir, autoSaveOutputs: true },
    customization: { operatorName: 'HUNTER', accentTheme: 'emerald' },
  });

  assert.equal(updated.backends.cortex.hasApiKey, true);
  assert.equal(updated.backends.cortex.maskedKey, 'cx-...9999');
  assert.equal(updated.voice.openaiLive.hasApiKey, true);
  assert.equal(updated.voice.openaiLive.maskedKey, 'sk-...8888');
  assert.equal(updated.customization.operatorName, 'HUNTER');

  // Verify raw secrets never appear in public state
  const pubJson = JSON.stringify(orchestrator.getPublicState());
  assert.equal(pubJson.includes('cx-secret-key-9999'), false);
  assert.equal(pubJson.includes('sk-voice-secret-8888'), false);

  // Save a note in Obsidian, then dispatch via J router with Obsidian note attached
  const noteSaved = orchestrator.saveObsidian({
    folder: 'Notes',
    title: 'Project Brief',
    content: 'Target local model is ASMOSS.',
  });

  const dispatchRes = await orchestrator.dispatchViaRouter({
    prompt: 'Summarize our local cost strategy',
    target: 'j',
    obsidianNotePath: noteSaved.path,
  });

  assert.equal(dispatchRes.decision.target, 'asmoss');
  assert.equal(dispatchRes.result.transport, 'cortex-http');
  assert.match(dispatchRes.result.output, /ASMOSS via Cortex/);
  assert.ok(dispatchRes.obsidianSaved?.ok, 'Auto-save to Obsidian should succeed');

  const routerStats = orchestrator.getCapabilities().router.stats;
  assert.equal(routerStats.totalRouted, 1);
  assert.equal(routerStats.localRouted, 1);
  assert.equal(routerStats.tokensSavedLocally, 120);
  assert.ok(routerStats.estimatedUsdSaved > 0);

  // Verify OpenAI Realtime Live Voice session creation uses stored voice secret
  const session = await orchestrator.agentManager.createOpenAiRealtimeSession({
    capabilities: orchestrator.getCapabilities(),
  });
  assert.equal(session.id, 'sess_123');
  assert.ok(fetchCalls.some((c) => c.url.includes('/v1/realtime/sessions')));
});
