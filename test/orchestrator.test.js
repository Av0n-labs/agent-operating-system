import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createOrchestratorServer } from '../src/app.js';

const execFileAsync = promisify(execFile);

function makeTempDirs() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-os-test-'));
  return {
    root,
    dataDir: path.join(root, 'data'),
    reposDir: path.join(root, 'managed-repos'),
    appsDir: path.join(root, 'generated-apps'),
  };
}

async function startTestServer(dirs, extraOpts = {}) {
  const { server, orchestrator } = await createOrchestratorServer({
    ...dirs,
    ollamaHost: 'http://127.0.0.1:59999', // ensure fast offline fallback in tests
    ...extraOpts,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    server,
    orchestrator,
    port,
    baseUrl: `http://127.0.0.1:${port}`,
  };
}

async function waitFor(predicate, timeoutMs = 6000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = await predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out waiting after ${timeoutMs}ms`);
}

test('Simple Mode lifecycle: Planning -> Building -> Ready -> One-Click SHADOW Launch', async () => {
  const dirs = makeTempDirs();
  const { server, baseUrl } = await startTestServer(dirs);

  try {
    const createRes = await fetch(`${baseUrl}/api/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        goal: 'Build a customer feedback board',
        stepDelayMs: 25,
      }),
    });
    assert.equal(createRes.status, 201);
    const { run } = await createRes.json();
    assert.ok(run.id.startsWith('run-'));

    const readyRun = await waitFor(async () => {
      const stateRes = await fetch(`${baseUrl}/api/state`);
      const state = await stateRes.json();
      const found = state.runs.find((r) => r.id === run.id);
      return found?.status === 'ready' ? found : null;
    });

    assert.equal(readyRun.steps.length, 5);
    assert.deepEqual(
      readyRun.steps.map((s) => s.assignedAgentId),
      ['muse', 'claude', 'gpt', 'grok', 'gemini']
    );
    assert.deepEqual(
      readyRun.steps.map((s) => s.agentId),
      ['muse', 'claude', 'gpt', 'grok', 'gemini']
    );
    assert.deepEqual(
      readyRun.steps.map((s) => s.botId),
      ['muse', 'claude', 'gpt', 'grok', 'gemini']
    );
    assert.ok(readyRun.steps.every((s) => s.status === 'completed'));
    assert.ok(readyRun.launchableApp?.url);

    const postRunState = await (await fetch(`${baseUrl}/api/state`)).json();
    for (const botId of ['claude', 'muse', 'gpt', 'grok', 'gemini']) {
      const bot = postRunState.bots.find((b) => b.id === botId);
      assert.ok(bot, `Expected bot ${botId} in GET /api/state`);
      assert.ok(
        bot.status === 'online' || bot.status === 'idle',
        `Expected ${botId} status online/idle after run, got ${bot.status}`
      );
      assert.ok(bot.metrics.requestsTotal >= 1, `Expected ${botId} requestsTotal >= 1`);
      assert.ok(bot.metrics.tokensUsed > 0, `Expected ${botId} tokensUsed > 0`);
      assert.ok(bot.lastResponse.length > 0, `Expected ${botId} lastResponse non-empty`);
    }

    const launchRes = await fetch(`${baseUrl}/api/runs/${run.id}/launch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(launchRes.status, 200);
    const { app } = await launchRes.json();
    assert.equal(app.status, 'running');

    const previewRes = await fetch(`${baseUrl}${app.url}`);
    assert.equal(previewRes.status, 200);
    const html = await previewRes.text();
    assert.match(html, /Build a customer feedback board/);
    assert.match(html, /SHADOW OS/);
    assert.doesNotMatch(html, /Agent Orchestrator OS|JARVIS/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});

test('Automatic rate-limit pause saves checkpoint to disk and auto-resumes across restart', async () => {
  const dirs = makeTempDirs();
  let srv1 = await startTestServer(dirs);

  try {
    const claudeBot = srv1.orchestrator.getAgent('claude');
    claudeBot.defaultCooldownMs = 1200;
    claudeBot.rateLimit.defaultCooldownMs = 1200;
    srv1.orchestrator.setAgentForceRateLimit('claude', true);

    const createRes = await fetch(`${srv1.baseUrl}/api/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        goal: 'Automate release checklist across services',
        stepDelayMs: 25,
      }),
    });
    const { run } = await createRes.json();

    // Step 2 (index 1) is assigned to claude
    const pausedRun = await waitFor(async () => {
      const state = await (await fetch(`${srv1.baseUrl}/api/state`)).json();
      const found = state.runs.find((r) => r.id === run.id);
      return found?.status === 'waiting_for_limit' ? found : null;
    });

    assert.equal(pausedRun.rateLimit.agentId, 'claude');
    assert.equal(pausedRun.currentStepIndex, 1);

    const checkpointFile = path.join(dirs.dataDir, 'runs', `${run.id}.json`);
    assert.ok(fs.existsSync(checkpointFile));
    const diskCheckpoint = JSON.parse(fs.readFileSync(checkpointFile, 'utf8'));
    assert.equal(diskCheckpoint.status, 'waiting_for_limit');
    assert.equal(diskCheckpoint.currentStepIndex, 1);

    await new Promise((resolve) => srv1.server.close(resolve));
    srv1 = null;

    const srv2 = await startTestServer(dirs);
    try {
      const resumedReady = await waitFor(async () => {
        const state = await (await fetch(`${srv2.baseUrl}/api/state`)).json();
        const found = state.runs.find((r) => r.id === run.id);
        return found?.status === 'ready' ? found : null;
      }, 6000);

      assert.equal(resumedReady.steps.length, 5);
      assert.ok(resumedReady.steps.every((s) => s.status === 'completed'));
    } finally {
      await new Promise((resolve) => srv2.server.close(resolve));
    }
  } finally {
    if (srv1) await new Promise((resolve) => srv1.server.close(resolve));
    fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});

test('Inspector compatibility: MCP servers, skills, plugins, system instructions, and test prompt', async () => {
  const dirs = makeTempDirs();
  const { server, baseUrl } = await startTestServer(dirs);

  try {
    const patchRes = await fetch(`${baseUrl}/api/agents/claude`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        systemInstructions: 'Custom SHADOW architect instruction v2',
        parameters: { temperature: 0.15 },
      }),
    });
    assert.equal(patchRes.status, 200);
    const { agent: patched } = await patchRes.json();
    assert.equal(patched.systemInstructions, 'Custom SHADOW architect instruction v2');
    assert.equal(patched.config.systemInstructions, 'Custom SHADOW architect instruction v2');
    assert.equal(patched.parameters.temperature, 0.15);
    assert.equal(patched.config.temperature, 0.15);

    const mcpRes = await fetch(`${baseUrl}/api/agents/gpt/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'SQLite Inspector',
        transport: 'stdio',
        endpoint: 'npx -y mcp-sqlite ./app.db',
        tools: 'query, schema',
      }),
    });
    assert.equal(mcpRes.status, 201);
    const { agent: gptWithMcp } = await mcpRes.json();
    const addedMcp = gptWithMcp.mcpServers.find((m) => m.name === 'SQLite Inspector');
    assert.ok(addedMcp);
    assert.deepEqual(addedMcp.tools, ['query', 'schema']);

    const toggleMcpRes = await fetch(`${baseUrl}/api/agents/gpt/mcp/${addedMcp.id}/toggle`, {
      method: 'POST',
    });
    assert.equal(toggleMcpRes.status, 200);
    const { agent: gptToggledMcp } = await toggleMcpRes.json();
    assert.equal(gptToggledMcp.mcpServers.find((m) => m.id === addedMcp.id).status, 'standby');

    const skillRes = await fetch(`${baseUrl}/api/agents/muse/skills`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'summary-polish',
        description: 'Keeps updates concise',
        content: 'Use max 2 sentences.',
      }),
    });
    assert.equal(skillRes.status, 201);
    const { agent: museWithSkill } = await skillRes.json();
    const addedSkill = museWithSkill.skills.find((s) => s.name === 'summary-polish');
    assert.ok(addedSkill);

    const toggleSkillRes = await fetch(`${baseUrl}/api/agents/muse/skills/${addedSkill.id}/toggle`, {
      method: 'POST',
    });
    assert.equal(toggleSkillRes.status, 200);
    const { agent: museToggledSkill } = await toggleSkillRes.json();
    assert.equal(museToggledSkill.skills.find((s) => s.id === addedSkill.id).enabled, false);

    const testRes = await fetch(`${baseUrl}/api/agents/grok/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'Verify active MCP connections' }),
    });
    assert.equal(testRes.status, 200);
    const { result } = await testRes.json();
    assert.match(result.response, /Grok/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});

test('Multi-repo GitHub cloner clones multiple repos, scans metadata, and rejects unsafe URLs', async () => {
  const dirs = makeTempDirs();
  const sampleRepo1 = path.join(dirs.root, 'sample-frontend');
  const sampleRepo2 = path.join(dirs.root, 'sample-backend');

  const initLocalRepo = async (dir, files) => {
    fs.mkdirSync(dir, { recursive: true });
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: dir });
    await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: dir });
    await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, 'utf8');
    }
    await execFileAsync('git', ['add', '.'], { cwd: dir });
    await execFileAsync('git', ['commit', '-m', 'Initial commit'], { cwd: dir });
  };

  await initLocalRepo(sampleRepo1, {
    'package.json': JSON.stringify({ name: 'frontend-portal', scripts: { dev: 'vite' } }),
    'CLAUDE.md': '# Frontend Rules\nUse accessible components.',
    'src/app.js': 'console.log("frontend");',
  });
  await initLocalRepo(sampleRepo2, {
    '.mcp.json': JSON.stringify({ mcpServers: { db: { command: 'mcp-db' } } }),
    '.github/workflows/ci.yml': 'name: CI\non: [push]',
    'server.py': 'print("backend")',
  });

  const { server, baseUrl } = await startTestServer(dirs);
  try {
    const badRes = await fetch(`${baseUrl}/api/repos/clone`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ repoUrl: 'https://evil.example.com/a/b;rm -rf /' }),
    });
    assert.equal(badRes.status, 400);

    const r1 = await fetch(`${baseUrl}/api/repos/clone`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ repoUrl: `file://${sampleRepo1}` }),
    });
    assert.equal(r1.status, 201);
    const { repo: repo1 } = await r1.json();

    const r2 = await fetch(`${baseUrl}/api/repos/clone`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ repoUrl: `file://${sampleRepo2}` }),
    });
    assert.equal(r2.status, 201);
    const { repo: repo2 } = await r2.json();

    assert.ok(repo1.scan.agentDocs.includes('CLAUDE.md'));
    assert.ok(repo1.scan.languages.includes('JavaScript'));
    assert.ok(repo2.scan.mcpConfig);
    assert.ok(repo2.scan.workflows.includes('ci.yml'));
    assert.ok(repo2.scan.languages.includes('Python'));

    const filesRes = await fetch(`${baseUrl}/api/repos/${repo1.id}/files`);
    assert.equal(filesRes.status, 200);
    const { entries } = await filesRes.json();
    assert.ok(entries.some((e) => e.name === 'CLAUDE.md'));

    const delRes = await fetch(`${baseUrl}/api/repos/${repo2.id}`, { method: 'DELETE' });
    assert.equal(delRes.status, 200);

    const state = await (await fetch(`${baseUrl}/api/state`)).json();
    assert.equal(state.repos.length, 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});

test('Health, canonical 4-bot state, and legacy state migration', async () => {
  const dirs = makeTempDirs();
  fs.mkdirSync(dirs.dataDir, { recursive: true });
  fs.writeFileSync(
    path.join(dirs.dataDir, 'orchestrator-state.json'),
    JSON.stringify({
      version: 1,
      agents: [
        {
          id: 'claude-code',
          name: 'Claude Code',
          rateLimit: { requestsRemaining: 30, requestsLimit: 40, tokensUsed: 4200 },
          parameters: { temperature: 0.15, maxTokens: 4096 },
        },
        {
          id: 'ollama',
          name: 'Local Ollama Mediator',
          rateLimit: { requestsRemaining: 900, requestsLimit: 999, tokensUsed: 500 },
        },
        {
          id: 'codex',
          name: 'ChatGPT / Codex',
          rateLimit: { requestsRemaining: 40, requestsLimit: 45, tokensUsed: 900 },
        },
        {
          id: 'antigravity',
          name: 'Antigravity',
          rateLimit: { requestsRemaining: 48, requestsLimit: 50, tokensUsed: 1100 },
        },
      ],
      runs: [
        {
          id: 'run-legacy1',
          goal: 'Legacy run',
          status: 'ready',
          currentStepIndex: 1,
          steps: [{ id: 'step-1', assignedAgentId: 'claude-code', status: 'completed' }],
        },
      ],
    }),
    'utf8'
  );

  const { server, port, baseUrl } = await startTestServer(dirs);
  try {
    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.os, 'SHADOW OS');
    assert.ok(health.time);

    const stateRes = await fetch(`${baseUrl}/api/state`);
    assert.equal(stateRes.status, 200);
    const state = await stateRes.json();
    assert.equal(state.system.osName, 'SHADOW OS');
    assert.equal(state.system.port, port);
    assert.ok(Array.isArray(state.commandQueue));
    assert.deepEqual(
      state.bots.map((b) => b.id),
      ['claude', 'muse', 'gpt', 'grok', 'gemini']
    );
    for (const bot of state.bots) {
      assert.equal(typeof bot.runtimeDetected, 'boolean');
      assert.equal(typeof bot.runtimeDetail, 'string');
      assert.equal(typeof bot.metrics.requestsTotal, 'number');
      assert.equal(typeof bot.config.hasApiKey, 'boolean');
      assert.equal(typeof bot.config.maskedKey, 'string');
    }

    const claudeBot = state.bots.find((b) => b.id === 'claude');
    assert.equal(claudeBot.metrics.tokensUsed, 4200);
    assert.equal(claudeBot.config.temperature, 0.15);
    assert.equal(state.runs[0].steps[0].assignedAgentId, 'claude');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});

test('Masked API key persistence across restart and zero raw secret leaks', async () => {
  const dirs = makeTempDirs();
  const rawSecret = 'sk-ant-secret-9876543210';
  let srv1 = await startTestServer(dirs);

  try {
    const patchRes = await fetch(`${srv1.baseUrl}/api/bots/claude/config`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        apiKey: rawSecret,
        temperature: 0.3,
        maxTokens: 3000,
      }),
    });
    assert.equal(patchRes.status, 200);
    const patchBody = await patchRes.json();
    assert.equal(patchBody.bot.config.hasApiKey, true);
    assert.equal(patchBody.bot.config.maskedKey, 'sk-...3210');
    assert.equal(JSON.stringify(patchBody).includes(rawSecret), false);

    const stateRes = await fetch(`${srv1.baseUrl}/api/state`);
    const stateText = await stateRes.text();
    assert.equal(stateText.includes(rawSecret), false);

    await new Promise((resolve) => srv1.server.close(resolve));
    srv1 = null;

    // Restart server and verify key persists server-side while remaining masked publicly
    const srv2 = await startTestServer(dirs);
    try {
      assert.equal(srv2.orchestrator.store.getSecretApiKey('claude'), rawSecret);
      const stateAfterRestart = await (await fetch(`${srv2.baseUrl}/api/state`)).json();
      const claude = stateAfterRestart.bots.find((b) => b.id === 'claude');
      assert.equal(claude.config.hasApiKey, true);
      assert.equal(claude.config.maskedKey, 'sk-...3210');
      assert.equal(JSON.stringify(stateAfterRestart).includes(rawSecret), false);

      // Clear the key with empty string
      const clearRes = await fetch(`${srv2.baseUrl}/api/bots/claude/config`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ apiKey: '' }),
      });
      assert.equal(clearRes.status, 200);
      const cleared = await clearRes.json();
      assert.equal(cleared.bot.config.hasApiKey, false);
      assert.equal(cleared.bot.config.maskedKey, '');
      assert.equal(srv2.orchestrator.store.getSecretApiKey('claude'), '');
    } finally {
      await new Promise((resolve) => srv2.server.close(resolve));
    }
  } finally {
    if (srv1) await new Promise((resolve) => srv1.server.close(resolve));
    fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});

test('Single-bot prompt dispatch and validation (400 / 404 / 200)', async () => {
  const dirs = makeTempDirs();
  const { server, baseUrl } = await startTestServer(dirs);

  try {
    const emptyRes = await fetch(`${baseUrl}/api/bots/claude/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: '   ' }),
    });
    assert.equal(emptyRes.status, 400);

    const unknownRes = await fetch(`${baseUrl}/api/bots/nonexistent/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'hello' }),
    });
    assert.equal(unknownRes.status, 404);

    for (const botId of ['claude', 'muse', 'gpt', 'grok', 'gemini']) {
      const res = await fetch(`${baseUrl}/api/bots/${botId}/prompt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: `Diagnostic ping for ${botId}` }),
      });
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.bot.id, botId);
      assert.equal(data.result.botId, botId);
      assert.ok(data.result.output.length > 0);
      assert.ok(data.bot.metrics.requestsTotal >= 1);
      assert.ok(data.bot.metrics.tokensUsed > 0);
      assert.ok(data.state.commandQueue.length >= 1);

      const stateBot = data.state.bots.find((b) => b.id === botId);
      assert.ok(stateBot.status === 'online' || stateBot.status === 'idle');
      assert.ok(stateBot.metrics.requestsTotal >= 1);
      assert.ok(stateBot.metrics.tokensUsed > 0);
      assert.ok(stateBot.lastResponse.length > 0);

      const freshState = await (await fetch(`${baseUrl}/api/state`)).json();
      const liveBot = freshState.bots.find((b) => b.id === botId);
      assert.ok(liveBot.status === 'online' || liveBot.status === 'idle');
      assert.ok(liveBot.metrics.requestsTotal >= 1);
      assert.ok(liveBot.metrics.tokensUsed > 0);
      assert.ok(liveBot.lastResponse.length > 0);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});

test('Parallel broadcast dispatch across all 4 bots and subsets', async () => {
  const dirs = makeTempDirs();
  const { server, baseUrl } = await startTestServer(dirs);

  try {
    const badRes = await fetch(`${baseUrl}/api/bots/broadcast`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: '' }),
    });
    assert.equal(badRes.status, 400);

    const allRes = await fetch(`${baseUrl}/api/bots/broadcast`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'Report telemetry status' }),
    });
    assert.equal(allRes.status, 200);
    const allData = await allRes.json();
    assert.deepEqual(Object.keys(allData.results).sort(), ['claude', 'gemini', 'gpt', 'grok', 'muse']);
    for (const botId of ['claude', 'muse', 'gpt', 'grok', 'gemini']) {
      assert.equal(allData.results[botId].botId, botId);
      assert.ok(allData.results[botId].output);
    }

    const subRes = await fetch(`${baseUrl}/api/bots/broadcast`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        prompt: 'Subset check',
        botIds: ['claude', 'grok'],
      }),
    });
    assert.equal(subRes.status, 200);
    const subData = await subRes.json();
    assert.deepEqual(Object.keys(subData.results).sort(), ['claude', 'grok']);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});

test('Bot actions: probe, pause, resume, simulate-limit auto-resume, reset-quota, clear-logs', async () => {
  const dirs = makeTempDirs();
  const { server, baseUrl } = await startTestServer(dirs);

  try {
    const badAction = await fetch(`${baseUrl}/api/bots/gpt/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'unknown-action' }),
    });
    assert.equal(badAction.status, 400);

    const probeRes = await fetch(`${baseUrl}/api/bots/gpt/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'probe' }),
    });
    assert.equal(probeRes.status, 200);

    const pauseRes = await fetch(`${baseUrl}/api/bots/gpt/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'pause' }),
    });
    assert.equal(pauseRes.status, 200);
    assert.equal((await pauseRes.json()).bot.status, 'standby');

    const blockedPrompt = await fetch(`${baseUrl}/api/bots/gpt/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'Should be blocked while paused' }),
    });
    assert.equal(blockedPrompt.status, 400);

    const resumeRes = await fetch(`${baseUrl}/api/bots/gpt/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'resume' }),
    });
    assert.equal(resumeRes.status, 200);
    assert.notEqual((await resumeRes.json()).bot.status, 'standby');

    const simRes = await fetch(`${baseUrl}/api/bots/gpt/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'simulate-limit', resetAfterMs: 300 }),
    });
    assert.equal(simRes.status, 200);
    assert.equal((await simRes.json()).bot.status, 'rate_limited');

    const limitPrompt = await fetch(`${baseUrl}/api/bots/gpt/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'Should return 429 during cooldown' }),
    });
    assert.equal(limitPrompt.status, 429);

    const autoResumedBot = await waitFor(async () => {
      const state = await (await fetch(`${baseUrl}/api/state`)).json();
      const b = state.bots.find((x) => x.id === 'gpt');
      return b?.status !== 'rate_limited' ? b : null;
    }, 3000);
    assert.ok(autoResumedBot.status === 'idle' || autoResumedBot.status === 'online');

    const resetRes = await fetch(`${baseUrl}/api/bots/gpt/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'reset-quota' }),
    });
    assert.equal(resetRes.status, 200);
    const resetData = await resetRes.json();
    assert.equal(resetData.bot.metrics.errorCount, 0);
    assert.equal(resetData.bot.metrics.requestsRemaining, resetData.bot.metrics.requestsLimit);

    const clearRes = await fetch(`${baseUrl}/api/bots/gpt/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'clear-logs' }),
    });
    assert.equal(clearRes.status, 200);
    assert.deepEqual((await clearRes.json()).bot.logs, []);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});

test('Live HTTP adapters and HTTP 429 Retry-After handling via local mock server', async () => {
  const dirs = makeTempDirs();
  const seenRequests = [];
  let force429OnGrok = false;

  const mockApiServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      seenRequests.push({
        url: req.url,
        headers: req.headers,
        body: bodyStr ? JSON.parse(bodyStr) : {},
      });

      if (req.url === '/anthropic/v1/messages') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            content: [{ type: 'text', text: 'Live Anthropic mock reply' }],
            usage: { input_tokens: 15, output_tokens: 25 },
          })
        );
        return;
      }

      if (req.url === '/muse/api/chat') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            message: { role: 'assistant', content: 'Live Muse mock reply' },
            prompt_eval_count: 10,
            eval_count: 14,
          })
        );
        return;
      }

      if (req.url === '/openai/v1/chat/completions') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [{ message: { role: 'assistant', content: 'Live GPT mock reply' } }],
            usage: { total_tokens: 44 },
          })
        );
        return;
      }

      if (req.url === '/xai/v1/chat/completions') {
        if (force429OnGrok) {
          res.writeHead(429, {
            'Content-Type': 'application/json',
            'Retry-After': '0.6',
          });
          res.end(JSON.stringify({ error: { message: 'Rate limit exceeded' } }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [{ message: { role: 'assistant', content: 'Live Grok mock reply' } }],
            usage: { total_tokens: 33 },
          })
        );
        return;
      }

      if (req.url === '/gemini/v1beta/models/gemini-2.5-flash:generateContent') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: 'Live Gemini mock reply' }] } }],
            usageMetadata: { totalTokenCount: 29 },
          })
        );
        return;
      }

      res.writeHead(404);
      res.end('Not found');
    });
  });

  await new Promise((resolve) => mockApiServer.listen(0, '127.0.0.1', resolve));
  const mockPort = mockApiServer.address().port;
  const mockBase = `http://127.0.0.1:${mockPort}`;

  const { server, baseUrl } = await startTestServer(dirs);
  try {
    // Configure all 4 bots against mock HTTP endpoints
    await fetch(`${baseUrl}/api/bots/claude/config`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        endpoint: `${mockBase}/anthropic/v1/messages`,
        executionMode: 'live-api',
        apiKey: 'sk-ant-mock-11112222',
      }),
    });
    await fetch(`${baseUrl}/api/bots/muse/config`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        endpoint: `${mockBase}/muse/api/chat`,
        executionMode: 'live-api',
      }),
    });
    await fetch(`${baseUrl}/api/bots/gpt/config`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        endpoint: `${mockBase}/openai/v1/chat/completions`,
        executionMode: 'live-api',
        apiKey: 'sk-openai-mock-33334444',
      }),
    });
    await fetch(`${baseUrl}/api/bots/grok/config`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        endpoint: `${mockBase}/xai/v1/chat/completions`,
        executionMode: 'live-api',
        apiKey: 'xai-mock-55556666',
      }),
    });
    await fetch(`${baseUrl}/api/bots/gemini/config`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        endpoint: `${mockBase}/gemini/v1beta`,
        executionMode: 'live-api',
        apiKey: 'AIza-mock-77778888',
      }),
    });

    const claudeRes = await (
      await fetch(`${baseUrl}/api/bots/claude/prompt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'Test Claude HTTP' }),
      })
    ).json();
    assert.equal(claudeRes.result.output, 'Live Anthropic mock reply');
    assert.equal(claudeRes.result.tokensDelta, 40);

    const museRes = await (
      await fetch(`${baseUrl}/api/bots/muse/prompt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'Test Muse HTTP' }),
      })
    ).json();
    assert.equal(museRes.result.output, 'Live Muse mock reply');

    const gptRes = await (
      await fetch(`${baseUrl}/api/bots/gpt/prompt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'Test GPT HTTP' }),
      })
    ).json();
    assert.equal(gptRes.result.output, 'Live GPT mock reply');

    const grokRes = await (
      await fetch(`${baseUrl}/api/bots/grok/prompt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'Test Grok HTTP' }),
      })
    ).json();
    assert.equal(grokRes.result.output, 'Live Grok mock reply');

    const geminiRes = await (
      await fetch(`${baseUrl}/api/bots/gemini/prompt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'Test Gemini HTTP' }),
      })
    ).json();
    assert.equal(geminiRes.result.output, 'Live Gemini mock reply');
    assert.equal(geminiRes.result.tokensDelta, 29);

    // Verify real auth headers were sent
    const claudeReq = seenRequests.find((r) => r.url === '/anthropic/v1/messages');
    assert.equal(claudeReq.headers['x-api-key'], 'sk-ant-mock-11112222');
    assert.equal(claudeReq.headers['anthropic-version'], '2023-06-01');
    const gptReq = seenRequests.find((r) => r.url === '/openai/v1/chat/completions');
    assert.equal(gptReq.headers.authorization, 'Bearer sk-openai-mock-33334444');
    const geminiReq = seenRequests.find((r) => r.url === '/gemini/v1beta/models/gemini-2.5-flash:generateContent');
    assert.equal(geminiReq.headers['x-goog-api-key'], 'AIza-mock-77778888');
    const grokReq = seenRequests.find((r) => r.url === '/xai/v1/chat/completions');
    assert.equal(grokReq.headers.authorization, 'Bearer xai-mock-55556666');

    // Verify HTTP 429 Retry-After triggers RateLimitError -> 429 response & auto-resume
    force429OnGrok = true;
    const xaiCallsBefore429 = seenRequests.filter((r) => r.url === '/xai/v1/chat/completions').length;
    const rlRes = await fetch(`${baseUrl}/api/bots/grok/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'Trigger upstream 429' }),
    });
    assert.equal(rlRes.status, 429);

    const stateDuringCooldown = await (await fetch(`${baseUrl}/api/state`)).json();
    const grokLimited = stateDuringCooldown.bots.find((b) => b.id === 'grok');
    assert.equal(grokLimited.status, 'rate_limited');
    assert.ok(grokLimited.rateLimitUntil);

    // Immediate second prompt must also return 429 without hitting upstream
    const secondRlRes = await fetch(`${baseUrl}/api/bots/grok/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'Should be blocked during cooldown' }),
    });
    assert.equal(secondRlRes.status, 429);
    const xaiCallsDuringCooldown = seenRequests.filter((r) => r.url === '/xai/v1/chat/completions').length;
    assert.equal(xaiCallsDuringCooldown, xaiCallsBefore429 + 1);

    force429OnGrok = false;
    const grokRecovered = await waitFor(async () => {
      const state = await (await fetch(`${baseUrl}/api/state`)).json();
      const grok = state.bots.find((b) => b.id === 'grok');
      return grok?.status !== 'rate_limited' ? grok : null;
    }, 3000);
    assert.ok(grokRecovered.status === 'online' || grokRecovered.status === 'idle');
    assert.equal(grokRecovered.rateLimitUntil, null);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await new Promise((resolve) => mockApiServer.close(resolve));
    fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});

test('SSE /api/events emits sanitized state, bot_event, and tick frames', async () => {
  const dirs = makeTempDirs();
  const { server, baseUrl } = await startTestServer(dirs);
  const controller = new AbortController();

  try {
    // Store an API key to ensure SSE never leaks raw secret
    const secret = 'sk-sse-secret-99887766';
    await fetch(`${baseUrl}/api/bots/gpt/config`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ apiKey: secret }),
    });

    const sseRes = await fetch(`${baseUrl}/api/events`, { signal: controller.signal });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    // Trigger a bot_event via prompt
    await fetch(`${baseUrl}/api/bots/claude/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'SSE event test' }),
    });

    await waitFor(async () => {
      const { value, done } = await reader.read();
      if (done) return false;
      buffer += decoder.decode(value, { stream: true });
      return (
        buffer.includes('event: state') &&
        buffer.includes('event: bot_event') &&
        buffer.includes('event: tick')
      );
    }, 4000);

    assert.equal(buffer.includes(secret), false);
  } finally {
    controller.abort();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});

test('Regression: HTTP 200 containing "429"/"rate limit"/1732429000 does not throw 429; malformed/empty upstream returns 502', async () => {
  const dirs = makeTempDirs();
  let mode = 'text429';
  const mockApiServer = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      if (mode === 'text429') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl-429xyz',
            created: 1732429000,
            choices: [
              { message: { role: 'assistant', content: 'HTTP 429 means rate limit exceeded.' } },
            ],
            usage: { total_tokens: 21 },
          })
        );
        return;
      }
      if (mode === 'malformed') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{not-valid-json');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: '' } }] }));
    });
  });

  await new Promise((resolve) => mockApiServer.listen(0, '127.0.0.1', resolve));
  const mockBase = `http://127.0.0.1:${mockApiServer.address().port}`;
  const { server, baseUrl } = await startTestServer(dirs);

  try {
    await fetch(`${baseUrl}/api/bots/grok/config`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        endpoint: `${mockBase}/v1/chat/completions`,
        executionMode: 'live-api',
        apiKey: 'xai-test-key',
      }),
    });

    const okRes = await fetch(`${baseUrl}/api/bots/grok/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'Explain HTTP 429' }),
    });
    assert.equal(okRes.status, 200);
    const okData = await okRes.json();
    assert.match(okData.result.output, /HTTP 429 means rate limit exceeded/);

    mode = 'malformed';
    const badJsonRes = await fetch(`${baseUrl}/api/bots/grok/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'Malformed JSON test' }),
    });
    assert.equal(badJsonRes.status, 502);

    mode = 'empty';
    const emptyRes = await fetch(`${baseUrl}/api/bots/grok/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'Empty content test' }),
    });
    assert.equal(emptyRes.status, 502);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await new Promise((resolve) => mockApiServer.close(resolve));
    fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});

test('Regression: null/array JSON bodies return 400, empty temperature returns 400, invalid mode returns 400, malformed Host handled', async () => {
  const dirs = makeTempDirs();
  const { server, port, baseUrl } = await startTestServer(dirs);

  try {
    for (const rawBody of ['null', '[]', '123', '"hello"']) {
      const broadcastRes = await fetch(`${baseUrl}/api/bots/broadcast`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: rawBody,
      });
      assert.equal(broadcastRes.status, 400, `Expected 400 for broadcast body ${rawBody}`);

      const configRes = await fetch(`${baseUrl}/api/bots/claude/config`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: rawBody,
      });
      assert.equal(configRes.status, 400, `Expected 400 for config body ${rawBody}`);
    }

    for (const badTemp of ['', '   ', null]) {
      const tempRes = await fetch(`${baseUrl}/api/bots/claude/config`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ temperature: badTemp }),
      });
      assert.equal(tempRes.status, 400);
    }

    const modeRes = await fetch(`${baseUrl}/api/bots/claude/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'Hi', mode: 'bogus-mode' }),
    });
    assert.equal(modeRes.status, 400);

    const malformedHostStatus = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          path: '/api/health',
          method: 'GET',
          headers: { Host: 'bad host:invalid:port' },
        },
        (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode));
        }
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(malformedHostStatus, 200);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});

test('Regression: StateStore.loadState() survives corrupt non-array runs/repos and non-object metrics/config', async () => {
  const dirs = makeTempDirs();
  fs.mkdirSync(dirs.dataDir, { recursive: true });
  fs.writeFileSync(
    path.join(dirs.dataDir, 'orchestrator-state.json'),
    JSON.stringify({
      version: 2,
      bots: [
        {
          id: 'claude',
          metrics: 'corrupt-metrics',
          config: 'corrupt-config',
          parameters: 'corrupt-params',
          rateLimit: 'corrupt-rateLimit',
        },
      ],
      runs: 'corrupt-runs',
      repos: { bad: true },
      apps: 'corrupt-apps',
      commandQueue: 42,
    }),
    'utf8'
  );

  const { server, baseUrl } = await startTestServer(dirs);
  try {
    const stateRes = await fetch(`${baseUrl}/api/state`);
    assert.equal(stateRes.status, 200);
    const state = await stateRes.json();
    assert.deepEqual(state.runs, []);
    assert.deepEqual(state.repos, []);
    assert.deepEqual(state.commandQueue, []);
    assert.equal(state.bots.length, 5);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});

test('Regression: pause clears rateLimitUntil, resumeRun preserves unrelated rate-limited bot, pauseRun during planning is respected', async () => {
  const dirs = makeTempDirs();
  const { server, orchestrator, baseUrl } = await startTestServer(dirs);

  try {
    // 1. simulate-limit followed by pause must permanently clear rateLimitUntil (and rateLimit.resetAt)
    const simRes = await fetch(`${baseUrl}/api/bots/claude/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'simulate-limit', resetAfterMs: 10000 }),
    });
    assert.equal(simRes.status, 200);
    assert.ok((await simRes.json()).bot.rateLimitUntil);

    const pauseBotRes = await fetch(`${baseUrl}/api/bots/claude/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'pause' }),
    });
    assert.equal(pauseBotRes.status, 200);
    const pausedBotPayload = await pauseBotRes.json();
    assert.equal(pausedBotPayload.bot.status, 'standby');
    assert.equal(pausedBotPayload.bot.rateLimitUntil, null);
    assert.equal(pausedBotPayload.bot.rateLimit.resetAt, null);

    await fetch(`${baseUrl}/api/bots/claude/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'resume' }),
    });

    // 2. pauseRun during planning must not be overwritten when planGoal finishes
    const origPlanGoal = orchestrator.agentManager.planGoal.bind(orchestrator.agentManager);
    orchestrator.agentManager.planGoal = async (args) => {
      await new Promise((r) => setTimeout(r, 120));
      return origPlanGoal(args);
    };

    const planRunRes = await fetch(`${baseUrl}/api/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ goal: 'Pause while planning', stepDelayMs: 20 }),
    });
    assert.equal(planRunRes.status, 201);
    const { run: planningRun } = await planRunRes.json();

    const pausePlanRes = await fetch(`${baseUrl}/api/runs/${planningRun.id}/pause`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(pausePlanRes.status, 200);
    assert.equal((await pausePlanRes.json()).run.status, 'paused');

    await new Promise((r) => setTimeout(r, 200));
    const stateAfterPlan = await (await fetch(`${baseUrl}/api/state`)).json();
    const stayedPaused = stateAfterPlan.runs.find((r) => r.id === planningRun.id);
    assert.equal(stayedPaused.status, 'paused');

    // 3. resumeRun on an unrelated run must preserve grok's active rate_limited cooldown
    await fetch(`${baseUrl}/api/bots/grok/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'simulate-limit', resetAfterMs: 10000 }),
    });

    // Resume the paused planningRun (which has 0 steps and is unrelated to grok)
    const resumeOtherRes = await fetch(`${baseUrl}/api/runs/${planningRun.id}/resume`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(resumeOtherRes.status, 200);

    const stateAfterOtherResume = await (await fetch(`${baseUrl}/api/state`)).json();
    const grokStillLimited = stateAfterOtherResume.bots.find((b) => b.id === 'grok');
    assert.equal(grokStillLimited.status, 'rate_limited');
    assert.ok(grokStillLimited.rateLimitUntil);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});

test('Regression: gpt and grok live-cli rate-limit stderr detection and concurrent prompt status tracking', async () => {
  const dirs = makeTempDirs();
  const { server, orchestrator, baseUrl } = await startTestServer(dirs, {
    execFileImpl: async () => {
      const err = new Error('CLI failed');
      err.stderr = 'Error 429: rate limit exceeded';
      throw err;
    },
  });

  try {
    orchestrator.agentManager.runtimeInfo.codexCliPath = '/usr/local/bin/codex';
    orchestrator.agentManager.runtimeInfo.grokCliPath = '/usr/local/bin/grok';

    for (const botId of ['gpt', 'grok']) {
      const res = await fetch(`${baseUrl}/api/bots/${botId}/prompt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'CLI 429 check', mode: 'live-cli' }),
      });
      assert.equal(res.status, 429);
    }

    // Concurrent prompts on claude keep status === 'running' until both complete
    let releaseFirst;
    const firstGate = new Promise((r) => {
      releaseFirst = r;
    });
    const origDispatch = orchestrator.agentManager.dispatchPrompt.bind(orchestrator.agentManager);
    let callNum = 0;
    orchestrator.agentManager.dispatchPrompt = async (args) => {
      callNum += 1;
      if (args.bot.id === 'claude' && callNum === 1) {
        await firstGate;
      }
      return origDispatch(args);
    };

    const p1 = fetch(`${baseUrl}/api/bots/claude/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'First concurrent prompt' }),
    });
    const p2 = fetch(`${baseUrl}/api/bots/claude/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'Second concurrent prompt' }),
    });

    const r2 = await p2;
    assert.equal(r2.status, 200);

    // While first prompt is still in-flight, claude must remain 'running'
    const midState = await (await fetch(`${baseUrl}/api/state`)).json();
    const claudeMid = midState.bots.find((b) => b.id === 'claude');
    assert.equal(claudeMid.status, 'running');

    releaseFirst();
    const r1 = await p1;
    assert.equal(r1.status, 200);

    const finalState = await (await fetch(`${baseUrl}/api/state`)).json();
    const claudeFinal = finalState.bots.find((b) => b.id === 'claude');
    assert.ok(claudeFinal.status === 'online' || claudeFinal.status === 'idle');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});

test('Regression: planGoal() steps expose agentId, botId, and assignedAgentId in [claude, muse, gpt, grok]', async () => {
  const dirs = makeTempDirs();
  const { server, orchestrator } = await startTestServer(dirs);

  try {
    const plan = await orchestrator.agentManager.planGoal({
      goal: 'Verify SHADOW step schema',
      repos: [],
      agents: orchestrator.state.bots,
    });
    assert.equal(plan.steps.length, 5);
    for (const step of plan.steps) {
      assert.ok(['claude', 'muse', 'gpt', 'grok', 'gemini'].includes(step.agentId));
      assert.ok(['claude', 'muse', 'gpt', 'grok', 'gemini'].includes(step.botId));
      assert.equal(step.agentId, step.assignedAgentId);
      assert.equal(step.botId, step.assignedAgentId);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});

test('Regression: live-cli exit-0 with "429" and "rate limit" succeeds (200), non-zero exit with "429" triggers 429', async () => {
  const { parseRateLimitSignal } = await import('../src/agents.js');
  assert.equal(parseRateLimitSignal('HTTP 429 rate limit exceeded', 0), null);
  assert.ok(parseRateLimitSignal('HTTP 429 rate limit exceeded', 1));

  const dirs = makeTempDirs();
  let shouldFailCli = false;
  const { server, orchestrator, baseUrl } = await startTestServer(dirs, {
    execFileImpl: async () => {
      if (shouldFailCli) {
        const err = new Error('CLI exited with error');
        err.code = 1;
        err.stderr = 'Error 429: rate limit exceeded';
        throw err;
      }
      return {
        stdout: 'Successfully explained HTTP 429 and rate limit backoff strategy.',
        stderr: 'Note: example status 429 / rate limit mentioned in documentation output',
      };
    },
  });

  try {
    orchestrator.agentManager.runtimeInfo.claudeCliPath = '/usr/local/bin/claude';
    orchestrator.agentManager.runtimeInfo.codexCliPath = '/usr/local/bin/codex';
    orchestrator.agentManager.runtimeInfo.grokCliPath = '/usr/local/bin/grok';

    // Exit-0 CLI output containing "429" and "rate limit" must return 200 without rate limiting
    for (const botId of ['claude', 'gpt', 'grok']) {
      const res = await fetch(`${baseUrl}/api/bots/${botId}/prompt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'Explain 429 rate limit handling', mode: 'live-cli' }),
      });
      assert.equal(res.status, 200, `Expected 200 for exit-0 live-cli on ${botId}`);
      const payload = await res.json();
      assert.match(payload.result.output, /429/);
      assert.equal(payload.bot.rateLimitUntil, null);
      assert.ok(payload.bot.status === 'online' || payload.bot.status === 'idle');
    }

    // Non-zero CLI error exit containing "429" must trigger 429
    shouldFailCli = true;
    for (const botId of ['claude', 'gpt', 'grok']) {
      const res = await fetch(`${baseUrl}/api/bots/${botId}/prompt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'Trigger real CLI 429', mode: 'live-cli' }),
      });
      assert.equal(res.status, 429, `Expected 429 for non-zero live-cli error on ${botId}`);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});

test('Regression: path traversal and missing extensioned static paths return 404 while extensionless SPA routes serve 200', async () => {
  const dirs = makeTempDirs();
  const { server, port, baseUrl } = await startTestServer(dirs);

  const rawGet = (rawPath) =>
    new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          path: rawPath,
          method: 'GET',
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            resolve({
              status: res.statusCode,
              body: Buffer.concat(chunks).toString('utf8'),
            });
          });
        }
      );
      req.on('error', reject);
      req.end();
    });

  try {
    const createRes = await fetch(`${baseUrl}/api/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ goal: 'Traversal guard verification', stepDelayMs: 15 }),
    });
    assert.equal(createRes.status, 201);
    const { run } = await createRes.json();

    await waitFor(async () => {
      const state = await (await fetch(`${baseUrl}/api/state`)).json();
      const found = state.runs.find((r) => r.id === run.id);
      return found?.status === 'ready' ? found : null;
    });
    await fetch(`${baseUrl}/api/runs/${run.id}/launch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });

    // fetch() collapses %2e%2e to /package.json before sending; both fetch() and raw wire requests must return 404
    const fetchPreviewTrav = await fetch(`${baseUrl}/preview/${run.id}/%2e%2e/%2e%2e/package.json`);
    assert.equal(fetchPreviewTrav.status, 404);
    assert.deepEqual(await fetchPreviewTrav.json(), { error: 'Not found.' });

    const rawPreviewTrav = await rawGet(`/preview/${run.id}/%2e%2e/%2e%2e/package.json`);
    assert.equal(rawPreviewTrav.status, 404);
    assert.deepEqual(JSON.parse(rawPreviewTrav.body), { error: 'Not found.' });

    const fetchPkg = await fetch(`${baseUrl}/package.json`);
    assert.equal(fetchPkg.status, 404);
    assert.deepEqual(await fetchPkg.json(), { error: 'Not found.' });

    const fetchMissingJs = await fetch(`${baseUrl}/missing.js`);
    assert.equal(fetchMissingJs.status, 404);
    assert.deepEqual(await fetchMissingJs.json(), { error: 'Not found.' });

    const fetchEncodedSlash = await fetch(`${baseUrl}/preview/${run.id}/..%2f..%2fpackage.json`);
    assert.equal(fetchEncodedSlash.status, 404);
    assert.deepEqual(await fetchEncodedSlash.json(), { error: 'Not found.' });

    const rawEncodedSlash = await rawGet(`/preview/${run.id}/..%2f..%2fpackage.json`);
    assert.equal(rawEncodedSlash.status, 404);
    assert.deepEqual(JSON.parse(rawEncodedSlash.body), { error: 'Not found.' });

    // Valid preview and extensionless SPA fallback still return 200
    const okPreview = await fetch(`${baseUrl}/preview/${run.id}/`);
    assert.equal(okPreview.status, 200);

    const spaRoute = await fetch(`${baseUrl}/dashboard`);
    assert.equal(spaRoute.status, 200);
    assert.match(await spaRoute.text(), /<title>SHADOW OS/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});

test('Tier 5 (S1, S3, WB-03, WB-07): Atomic config updates, strict type guards, cooldown validation, and MCP/Skill trimming', async () => {
  const dirs = makeTempDirs();
  const { server, orchestrator, baseUrl } = await startTestServer(dirs);

  try {
    const initialBot = orchestrator.getPublicState().bots.find((b) => b.id === 'claude');
    const origModel = initialBot.model;
    const origEndpoint = initialBot.endpoint;
    const origMode = initialBot.executionMode;

    // S1: Partial mutation on invalid config must not persist
    const badCfgRes = await fetch(`${baseUrl}/api/bots/claude/config`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'MUTATED-MODEL',
        endpoint: 'https://mutated.example.com/v1/messages',
        executionMode: 'standby',
        temperature: 'invalid-temp',
      }),
    });
    assert.equal(badCfgRes.status, 400);
    const afterBadCfg = (await (await fetch(`${baseUrl}/api/state`)).json()).bots.find((b) => b.id === 'claude');
    assert.equal(afterBadCfg.model, origModel);
    assert.equal(afterBadCfg.endpoint, origEndpoint);
    assert.equal(afterBadCfg.executionMode, origMode);

    // S1: Array/boolean/object coercion rejected with 400
    for (const badPayload of [
      { temperature: [] },
      { temperature: [1] },
      { temperature: true },
      { maxTokens: [42] },
      { maxTokens: {} },
      { endpoint: [] },
      { executionMode: ['live-api'] },
      { systemInstructions: 123 },
      { apiKey: ['secret'] },
    ]) {
      const r = await fetch(`${baseUrl}/api/bots/claude/config`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(badPayload),
      });
      assert.equal(r.status, 400, `Expected 400 for config payload ${JSON.stringify(badPayload)}`);
    }

    // S3: Strict type validation on prompt, mode, systemPrompt, botIds, goal, stepDelayMs
    for (const badPrompt of [
      { prompt: { foo: 1 } },
      { prompt: 12345 },
      { prompt: ['hello'] },
      { prompt: 'hi', mode: 0 },
      { prompt: 'hi', mode: false },
      { prompt: 'hi', mode: ['auto'] },
      { prompt: 'hi', mode: '' },
      { prompt: 'hi', systemPrompt: { sys: 1 } },
    ]) {
      const r = await fetch(`${baseUrl}/api/bots/claude/prompt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(badPrompt),
      });
      assert.equal(r.status, 400, `Expected 400 for prompt payload ${JSON.stringify(badPrompt)}`);
    }

    for (const badBroadcast of [
      { prompt: 'hi', botIds: 'claude' },
      { prompt: 'hi', botIds: [123] },
      { prompt: { x: 1 } },
      { prompt: 'hi', mode: 0 },
    ]) {
      const r = await fetch(`${baseUrl}/api/bots/broadcast`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(badBroadcast),
      });
      assert.equal(r.status, 400, `Expected 400 for broadcast payload ${JSON.stringify(badBroadcast)}`);
    }

    for (const badRun of [
      { goal: { foo: 1 } },
      { goal: 12345 },
      { goal: 'Valid goal', stepDelayMs: 'fast' },
      { goal: 'Valid goal', stepDelayMs: -10 },
    ]) {
      const r = await fetch(`${baseUrl}/api/runs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(badRun),
      });
      assert.equal(r.status, 400, `Expected 400 for run payload ${JSON.stringify(badRun)}`);
    }
    await assert.rejects(
      () => orchestrator.startRun({ goal: 'NaN delay check', stepDelayMs: Number.NaN }),
      (err) => err.statusCode === 400
    );

    // WB-03: Cooldown validation returns 400 with zero partial mutation
    for (const badReset of ['abc', 0, -50, 1e18, []]) {
      const r = await fetch(`${baseUrl}/api/bots/claude/action`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'simulate-limit', resetAfterMs: badReset }),
      });
      assert.equal(r.status, 400, `Expected 400 for resetAfterMs=${JSON.stringify(badReset)}`);
      const claudeState = orchestrator.getPublicState().bots.find((b) => b.id === 'claude');
      assert.notEqual(claudeState.status, 'rate_limited');
    }

    const runRes = await fetch(`${baseUrl}/api/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ goal: 'Cooldown test run', stepDelayMs: 60 }),
    });
    const { run } = await runRes.json();
    const badSimRun = await fetch(`${baseUrl}/api/runs/${run.id}/simulate-limit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ retryAfterMs: 'abc' }),
    });
    assert.equal(badSimRun.status, 400);
    await waitFor(async () => {
      const s = await (await fetch(`${baseUrl}/api/state`)).json();
      return s.runs.find((r) => r.id === run.id)?.status === 'ready';
    });

    // WB-07: Whitespace-only or non-string MCP/Skill payloads rejected with 400
    for (const badMcp of [
      { name: '   ', endpoint: '   ' },
      { name: { x: 1 }, endpoint: 'http://localhost:8080' },
      { name: 'ValidMCP', endpoint: { y: 2 } },
    ]) {
      const r = await fetch(`${baseUrl}/api/agents/claude/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(badMcp),
      });
      assert.equal(r.status, 400);
    }

    for (const badSkill of [{ name: '   ' }, { name: { x: 1 } }]) {
      const r = await fetch(`${baseUrl}/api/agents/claude/skills`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(badSkill),
      });
      assert.equal(r.status, 400);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});

test('Tier 5 (S2, WB-02, WB-05): 0-step planning resume, rate_limited executeStep guard, and pause/resume concurrency', async () => {
  const dirs = makeTempDirs();
  const { server, orchestrator, baseUrl } = await startTestServer(dirs);

  try {
    // S2: Delay planGoal, pause while 0-step planning, wait, then resume -> must produce 4 steps & complete ready
    const origPlanGoal = orchestrator.agentManager.planGoal.bind(orchestrator.agentManager);
    orchestrator.agentManager.planGoal = async (args) => {
      await new Promise((r) => setTimeout(r, 80));
      return origPlanGoal(args);
    };

    const createRes = await fetch(`${baseUrl}/api/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ goal: 'Resume 0-step planning run', stepDelayMs: 25 }),
    });
    assert.equal(createRes.status, 201);
    const { run: planRun } = await createRes.json();

    const pauseRes = await fetch(`${baseUrl}/api/runs/${planRun.id}/pause`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(pauseRes.status, 200);
    const pausedPayload = await pauseRes.json();
    assert.equal(pausedPayload.run.status, 'paused');
    assert.equal(pausedPayload.run.steps.length, 0);

    await new Promise((r) => setTimeout(r, 120));
    const resumeRes = await fetch(`${baseUrl}/api/runs/${planRun.id}/resume`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(resumeRes.status, 200);
    const { run: resumedRun } = await resumeRes.json();
    assert.equal(resumedRun.status, 'ready');
    assert.equal(resumedRun.steps.length, 5);
    assert.ok(resumedRun.steps.every((s) => s.status === 'completed'));
    assert.ok(resumedRun.launchableApp?.url);

    // Restore fast planGoal
    orchestrator.agentManager.planGoal = origPlanGoal;

    // WB-02: Put claude into rate_limited, start run -> step 2 pauses run instead of clobbering claude
    await fetch(`${baseUrl}/api/bots/claude/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'simulate-limit', resetAfterMs: 10000 }),
    });
    const rlRunRes = await fetch(`${baseUrl}/api/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ goal: 'Respect active bot 429 cooldown', stepDelayMs: 15 }),
    });
    const { run: rlRun } = await rlRunRes.json();

    const pausedForLimit = await waitFor(async () => {
      const s = await (await fetch(`${baseUrl}/api/state`)).json();
      const found = s.runs.find((r) => r.id === rlRun.id);
      return found?.status === 'waiting_for_limit' ? found : null;
    });
    assert.equal(pausedForLimit.currentStepIndex, 1);
    const claudeDuringPause = (await (await fetch(`${baseUrl}/api/state`)).json()).bots.find((b) => b.id === 'claude');
    assert.equal(claudeDuringPause.status, 'rate_limited');
    await fetch(`${baseUrl}/api/runs/${rlRun.id}/pause`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    await fetch(`${baseUrl}/api/bots/claude/action`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'resume' }) });

    // WB-05: pauseRun mid-step followed immediately by resumeRun -> completes cleanly with 4 completed steps
    const raceRes = await fetch(`${baseUrl}/api/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ goal: 'Pause resume race test', stepDelayMs: 120 }),
    });
    const { run: raceRun } = await raceRes.json();
    await waitFor(async () => {
      const r = orchestrator.getRun(raceRun.id);
      return r?.status === 'building' && r.steps[0]?.status === 'running' ? r : null;
    });
    orchestrator.pauseRun(raceRun.id);
    const afterImmediateResume = await orchestrator.resumeRun(raceRun.id);
    assert.equal(afterImmediateResume.status, 'ready');
    assert.equal(afterImmediateResume.steps.length, 5);
    assert.ok(afterImmediateResume.steps.every((s) => s.status === 'completed'));

    // WB-05: Paused run's in-flight executeStep error must not overwrite 'paused' with 'failed'
    const origExecuteStep = orchestrator.agentManager.executeStep.bind(orchestrator.agentManager);
    orchestrator.agentManager.executeStep = async (args) => {
      if (args.run.goal === 'Pause error isolation' && args.step.id === 'step-1') {
        await new Promise((r) => setTimeout(r, 80));
        throw new Error('Transient mid-step error after pause');
      }
      return origExecuteStep(args);
    };
    const errPauseRes = await fetch(`${baseUrl}/api/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ goal: 'Pause error isolation', stepDelayMs: 20 }),
    });
    const { run: errPauseRun } = await errPauseRes.json();
    await waitFor(async () => {
      const r = orchestrator.getRun(errPauseRun.id);
      return r?.status === 'building' && r.steps[0]?.status === 'running' ? r : null;
    });
    orchestrator.pauseRun(errPauseRun.id);
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(orchestrator.getRun(errPauseRun.id).status, 'paused');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});

test('Tier 5 (S4, WB-01, WB-04, WB-06, WB-08, WB-09, Minors): CLI env keys, preview/runId guards, store recovery, 429 boundaries, repo validation, >1MB payload', async () => {
  const dirs = makeTempDirs();
  const capturedEnvs = {};
  const { server, orchestrator, port, baseUrl } = await startTestServer(dirs, {
    execFileImpl: async (_cmd, _args, opts = {}) => {
      if (opts?.env?.ANTHROPIC_API_KEY) capturedEnvs.claude = { ...opts.env };
      if (opts?.env?.OPENAI_API_KEY) capturedEnvs.gpt = { ...opts.env };
      if (opts?.env?.XAI_API_KEY) capturedEnvs.grok = { ...opts.env };
      return { stdout: 'cli-ok', stderr: '' };
    },
  });

  try {
    orchestrator.agentManager.runtimeInfo.claudeCliPath = '/usr/local/bin/claude';
    orchestrator.agentManager.runtimeInfo.codexCliPath = '/usr/local/bin/codex';
    orchestrator.agentManager.runtimeInfo.grokCliPath = '/usr/local/bin/grok';

    // S4: Inject stored API keys into claude, gpt, grok live-cli child env without leaking in /api/state
    const keys = {
      claude: 'sk-ant-cli-secret-1111',
      gpt: 'sk-oai-cli-secret-2222',
      grok: 'xai-cli-secret-3333',
    };
    for (const [botId, apiKey] of Object.entries(keys)) {
      const cfgRes = await fetch(`${baseUrl}/api/bots/${botId}/config`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ apiKey }),
      });
      assert.equal(cfgRes.status, 200);
      const cliRes = await fetch(`${baseUrl}/api/bots/${botId}/prompt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'CLI env check', mode: 'live-cli' }),
      });
      assert.equal(cliRes.status, 200);
    }
    assert.equal(capturedEnvs.claude?.ANTHROPIC_API_KEY, keys.claude);
    assert.equal(capturedEnvs.gpt?.OPENAI_API_KEY, keys.gpt);
    assert.equal(capturedEnvs.grok?.XAI_API_KEY, keys.grok);
    assert.equal(capturedEnvs.grok?.GROK_API_KEY, keys.grok);
    const pubJson = JSON.stringify(await (await fetch(`${baseUrl}/api/state`)).json());
    for (const secret of Object.values(keys)) {
      assert.equal(pubJson.includes(secret), false);
    }

    // WB-01: Empty/symbol-only runId must not expose valid sibling run previews
    const runRes = await fetch(`${baseUrl}/api/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ goal: 'Preview isolation check', stepDelayMs: 10 }),
    });
    const { run } = await runRes.json();
    await waitFor(async () => {
      const s = await (await fetch(`${baseUrl}/api/state`)).json();
      return s.runs.find((r) => r.id === run.id)?.status === 'ready';
    });
    await fetch(`${baseUrl}/api/runs/${run.id}/launch`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });

    for (const badPreview of [`/preview/.../${run.id}/index.html`, `/preview/!!!/${run.id}/index.html`]) {
      const r = await fetch(`${baseUrl}${badPreview}`);
      assert.equal(r.status, 404, `Expected 404 for ${badPreview}`);
    }
    assert.throws(() => orchestrator.appLauncher.getAppDir('...'));
    assert.throws(() => orchestrator.store.getRunPath('!!!'));

    // WB-06: Word boundaries in parseRateLimitSignal
    const { parseRateLimitSignal } = await import('../src/agents.js');
    assert.equal(parseRateLimitSignal('{"error":{"message":"Internal failure req-1732429000"}}', 500), null);
    assert.equal(parseRateLimitSignal('Error req-4290 failed', 500), null);
    assert.ok(parseRateLimitSignal('HTTP 429 too many requests', 429));
    assert.ok(parseRateLimitSignal('{"error":{"type":"rate_limit_error"}}', 400));

    // WB-08: Reject . and .. as GitHub owner or repo
    const { normalizeRepoInput } = await import('../src/repos.js');
    for (const badRepo of ['../evil', './repo', 'owner/..', 'owner/.', 'https://github.com/../evil', 'https://github.com/owner/..', 'https://github.com/./evil']) {
      assert.throws(() => normalizeRepoInput(badRepo), /Invalid GitHub repository owner or name|GitHub URL must include owner/);
    }

    // WB-04 & Minor 1 & Minor 3: Corrupted run checkpoint clamping + legacy step.agentId/botId migration
    const { StateStore } = await import('../src/store.js');
    const corruptDirs = makeTempDirs();
    try {
      const corruptStore = new StateStore(corruptDirs.dataDir);
      corruptStore.writeJsonAtomic(path.join(corruptDirs.dataDir, 'runs', 'run-corrupt1.json'), {
        id: 'run-corrupt1',
        goal: 'Corrupt recovery',
        status: 'paused',
        currentStepIndex: -1,
        targetRepoIds: 'not-an-array',
        steps: [
          { id: 'step-1', title: 'S1', assignedAgentId: 'antigravity', agentId: 'antigravity', botId: 'antigravity', status: 'pending' },
        ],
      });
      corruptStore.writeJsonAtomic(path.join(corruptDirs.dataDir, 'orchestrator-state.json'), {
        version: 2,
        bots: [],
        runs: [{ id: 'run-corrupt1', goal: 'Corrupt recovery', status: 'paused', currentStepIndex: 99, targetRepoIds: 123, steps: [] }],
      });
      const loaded = corruptStore.loadState();
      const loadedRun = loaded.runs.find((r) => r.id === 'run-corrupt1');
      assert.equal(loadedRun.currentStepIndex, 0);
      assert.deepEqual(loadedRun.targetRepoIds, []);
      assert.equal(loadedRun.steps[0].assignedAgentId, 'grok');
      assert.equal(loadedRun.steps[0].agentId, 'grok');
      assert.equal(loadedRun.steps[0].botId, 'grok');
    } finally {
      fs.rmSync(corruptDirs.root, { recursive: true, force: true });
    }

    // Minor 4: probeRuntime clears timeout in finally even when fetch throws
    const origClearTimeout = globalThis.clearTimeout;
    let clearedCount = 0;
    globalThis.clearTimeout = (id) => {
      clearedCount += 1;
      return origClearTimeout(id);
    };
    const origFetch = orchestrator.agentManager.fetchImpl;
    try {
      orchestrator.agentManager.fetchImpl = async () => {
        throw new Error('Ollama unreachable');
      };
      await orchestrator.agentManager.probeRuntime(orchestrator.state.bots);
      assert.ok(clearedCount >= 1, 'Expected probeRuntime to clearTimeout in finally');
    } finally {
      globalThis.clearTimeout = origClearTimeout;
      orchestrator.agentManager.fetchImpl = origFetch;
    }

    // WB-09: >1MB JSON payload returns 413 cleanly over TCP without tearing down socket
    const bigPayload = JSON.stringify({ prompt: 'A'.repeat(1024 * 1024 + 256) });
    const bigRes = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          path: '/api/bots/claude/prompt',
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(bigPayload),
          },
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
        }
      );
      req.on('error', reject);
      req.end(bigPayload);
    });
    assert.equal(bigRes.status, 413);
    assert.match(bigRes.body, /too large/i);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});

test('Tier 5 Round 2 (R2-01, R2-02, R2-06): Rate-limit/error race, standby pause race, and concurrent resumeRun', async () => {
  const dirs = makeTempDirs();
  const { server, orchestrator, baseUrl } = await startTestServer(dirs);

  try {
    // R2-01: In-flight executeStep error after triggerRateLimit must not overwrite waiting_for_limit with failed
    const origExecuteStep = orchestrator.agentManager.executeStep.bind(orchestrator.agentManager);
    let failFirstAttempt = true;
    orchestrator.agentManager.executeStep = async (args) => {
      if (args.run.goal === 'R2-01 limit vs error race' && args.step.id === 'step-1' && failFirstAttempt) {
        failFirstAttempt = false;
        await new Promise((r) => setTimeout(r, 90));
        throw new Error('Late step failure after simulate-limit');
      }
      return origExecuteStep(args);
    };

    const r1Res = await fetch(`${baseUrl}/api/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ goal: 'R2-01 limit vs error race', stepDelayMs: 15 }),
    });
    assert.equal(r1Res.status, 201);
    const { run: r1 } = await r1Res.json();

    await waitFor(async () => {
      const live = orchestrator.getRun(r1.id);
      return live?.status === 'building' && live.steps[0]?.status === 'running' ? live : null;
    });

    const simRes = await fetch(`${baseUrl}/api/runs/${r1.id}/simulate-limit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ retryAfterMs: 300 }),
    });
    assert.equal(simRes.status, 200);
    assert.equal((await simRes.json()).run.status, 'waiting_for_limit');

    // Wait past the 90ms delayed throw, before the 300ms auto-resume fires
    await new Promise((r) => setTimeout(r, 140));
    assert.equal(orchestrator.getRun(r1.id).status, 'waiting_for_limit');

    const r1Done = await waitFor(async () => {
      const live = orchestrator.getRun(r1.id);
      return live?.status === 'ready' ? live : null;
    });
    assert.equal(r1Done.status, 'ready');
    orchestrator.agentManager.executeStep = origExecuteStep;

    // R2-02: In-flight promptBot completion & run lifecycle must not overwrite bot 'standby' status
    const origDispatch = orchestrator.agentManager.dispatchPrompt.bind(orchestrator.agentManager);
    orchestrator.agentManager.dispatchPrompt = async (args) => {
      if (args.bot.id === 'claude' && args.prompt === 'Slow claude prompt') {
        await new Promise((r) => setTimeout(r, 80));
      }
      return origDispatch(args);
    };

    const slowPromptPromise = fetch(`${baseUrl}/api/bots/claude/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'Slow claude prompt' }),
    });
    await waitFor(() => (orchestrator.getBot('claude')?.status === 'running' ? true : null));

    const pauseBotRes = await fetch(`${baseUrl}/api/bots/claude/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'pause' }),
    });
    assert.equal(pauseBotRes.status, 200);
    assert.equal((await pauseBotRes.json()).bot.status, 'standby');

    const slowPromptRes = await slowPromptPromise;
    assert.equal(slowPromptRes.status, 200);
    assert.equal(orchestrator.getBot('claude').status, 'standby');

    await fetch(`${baseUrl}/api/bots/claude/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'resume' }),
    });
    orchestrator.agentManager.dispatchPrompt = origDispatch;

    // Also verify standby muse stays standby across startRun -> ready
    await fetch(`${baseUrl}/api/bots/muse/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'pause' }),
    });
    const standbyRunRes = await fetch(`${baseUrl}/api/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ goal: 'Preserve muse standby', stepDelayMs: 15 }),
    });
    const { run: standbyRun } = await standbyRunRes.json();
    assert.equal(orchestrator.getBot('muse').status, 'standby');
    await waitFor(() => (orchestrator.getRun(standbyRun.id)?.status === 'ready' ? true : null));
    assert.equal(orchestrator.getBot('muse').status, 'standby');
    await fetch(`${baseUrl}/api/bots/muse/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'resume' }),
    });

    // R2-06: Concurrent resumeRun calls while prevExec is still active must both return 'ready', never stale 'building'
    const concRes = await fetch(`${baseUrl}/api/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ goal: 'R2-06 concurrent resume', stepDelayMs: 90 }),
    });
    const { run: concRun } = await concRes.json();
    await waitFor(() => {
      const live = orchestrator.getRun(concRun.id);
      return live?.status === 'building' && live.steps[0]?.status === 'running' ? live : null;
    });
    orchestrator.pauseRun(concRun.id);

    const [resA, resB] = await Promise.all([
      fetch(`${baseUrl}/api/runs/${concRun.id}/resume`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      }),
      fetch(`${baseUrl}/api/runs/${concRun.id}/resume`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      }),
    ]);
    assert.equal(resA.status, 200);
    assert.equal(resB.status, 200);
    const bodyA = await resA.json();
    const bodyB = await resB.json();
    assert.equal(bodyA.run.status, 'ready');
    assert.equal(bodyB.run.status, 'ready');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});

test('Tier 5 Round 2 (R2-03, R2-04, R2-05, trailing-slash static 404): Muse trailing slash, simulate-limit agentId, null-proto LEGACY_ID_MAP, /styles.css/ 404', async () => {
  const dirs = makeTempDirs();
  const capturedMuseRequests = [];
  const { server, orchestrator, baseUrl } = await startTestServer(dirs, {
    fetchImpl: async (url, init = {}) => {
      if ((init.method || 'GET').toUpperCase() === 'POST') {
        capturedMuseRequests.push({ url: String(url), body: init.body ? JSON.parse(init.body) : null });
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: 'Muse OpenAI trailing-slash response' } }],
          usage: { total_tokens: 42 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    },
  });

  try {
    // R2-03: Muse OpenAI-compatible URL with trailing slash receives OpenAI shape (max_tokens), not Ollama (options.num_predict)
    const cfgRes = await fetch(`${baseUrl}/api/bots/muse/config`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        endpoint: 'http://127.0.0.1:8080/v1/chat/completions/',
        executionMode: 'live-api',
      }),
    });
    assert.equal(cfgRes.status, 200);

    const promptRes = await fetch(`${baseUrl}/api/bots/muse/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'Trailing slash check' }),
    });
    assert.equal(promptRes.status, 200);
    const promptPayload = await promptRes.json();
    assert.equal(promptPayload.result.transport, 'muse-openai-http');
    assert.equal(capturedMuseRequests.length, 1);
    assert.equal(capturedMuseRequests[0].url, 'http://127.0.0.1:8080/v1/chat/completions');
    assert.equal(typeof capturedMuseRequests[0].body.max_tokens, 'number');
    assert.equal(capturedMuseRequests[0].body.options, undefined);

    // R2-04: triggerRateLimit validates agentId (400 for non-string/blank, 404 for unknown bot)
    const runRes = await fetch(`${baseUrl}/api/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ goal: 'R2-04 agentId validation', stepDelayMs: 60 }),
    });
    const { run } = await runRes.json();
    await waitFor(() => (orchestrator.getRun(run.id)?.status === 'building' ? true : null));

    for (const badAgentId of [{ evil: 1 }, '', '   ', 123, ['claude'], false]) {
      const r = await fetch(`${baseUrl}/api/runs/${run.id}/simulate-limit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentId: badAgentId, retryAfterMs: 500 }),
      });
      assert.equal(r.status, 400, `Expected 400 for agentId=${JSON.stringify(badAgentId)}`);
    }
    const unknownRes = await fetch(`${baseUrl}/api/runs/${run.id}/simulate-limit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: 'unknown-bot', retryAfterMs: 500 }),
    });
    assert.equal(unknownRes.status, 404);
    assert.notEqual(orchestrator.getRun(run.id).status, 'waiting_for_limit');
    await waitFor(() => (orchestrator.getRun(run.id)?.status === 'ready' ? true : null));

    // R2-05: LEGACY_ID_MAP has null prototype and ignores Object.prototype keys like constructor/toString
    const { LEGACY_ID_MAP, StateStore } = await import('../src/store.js');
    assert.equal(Object.getPrototypeOf(LEGACY_ID_MAP), null);
    assert.equal(LEGACY_ID_MAP['constructor'], undefined);
    assert.equal(LEGACY_ID_MAP['toString'], undefined);

    const protoDirs = makeTempDirs();
    try {
      const protoStore = new StateStore(protoDirs.dataDir);
      protoStore.writeJsonAtomic(path.join(protoDirs.dataDir, 'runs', 'run-proto1.json'), {
        id: 'run-proto1',
        goal: 'Proto check',
        status: 'paused',
        currentStepIndex: 0,
        rateLimit: { agentId: 'toString' },
        steps: [
          { id: 'step-1', title: 'S1', assignedAgentId: 'constructor', agentId: 'toString', botId: 'valueOf', status: 'pending' },
        ],
      });
      protoStore.writeJsonAtomic(path.join(protoDirs.dataDir, 'orchestrator-state.json'), {
        version: 2,
        bots: [],
        runs: [{ id: 'run-proto1', goal: 'Proto check', status: 'paused', currentStepIndex: 0, steps: [] }],
      });
      const loaded = protoStore.loadState();
      const loadedRun = loaded.runs.find((r) => r.id === 'run-proto1');
      assert.equal(loadedRun.steps[0].assignedAgentId, 'constructor');
      assert.equal(loadedRun.steps[0].agentId, 'toString');
      assert.equal(loadedRun.steps[0].botId, 'valueOf');
      assert.equal(loadedRun.rateLimit.agentId, 'toString');
    } finally {
      fs.rmSync(protoDirs.root, { recursive: true, force: true });
    }

    // Informational Note (b): Trailing-slash static asset paths return 404 while /, /styles.css, /dashboard, and /preview/:id/ return 200
    await fetch(`${baseUrl}/api/runs/${run.id}/launch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    const slashCss = await fetch(`${baseUrl}/styles.css/`);
    assert.equal(slashCss.status, 404);
    assert.deepEqual(await slashCss.json(), { error: 'Not found.' });

    const slashMissing = await fetch(`${baseUrl}/missing-dir/`);
    assert.equal(slashMissing.status, 404);

    assert.equal((await fetch(`${baseUrl}/`)).status, 200);
    assert.equal((await fetch(`${baseUrl}/styles.css`)).status, 200);
    assert.equal((await fetch(`${baseUrl}/dashboard`)).status, 200);
    assert.equal((await fetch(`${baseUrl}/preview/${run.id}/`)).status, 200);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});
