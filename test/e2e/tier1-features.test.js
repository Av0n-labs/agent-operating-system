import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  WORKSPACE_ROOT,
  startShadowServer,
  createMockUpstreamServer,
  connectSse,
  createTempGitRepo,
  httpJson,
  waitFor,
  delay,
} from './helpers/server-harness.js';
import { launchBrowser } from './helpers/browser-harness.js';
import {
  auditHudZones,
  auditHudLayout,
  dispatchHudPrompt,
  openBotInspector,
  openRepoModal,
  findForbiddenLegacyTerms,
} from './helpers/hud-audit.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const RUNNER_PATH = path.resolve(__dirname, 'run-e2e.js');

// ============================================================================
// F1: SHADOW OS Branding & Placeholder Purge (5 tests)
// ============================================================================

test('T1-F1-01: Health endpoint reports SHADOW OS', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());

  const res = await httpJson(`${srv.baseUrl}/api/health`);
  assert.equal(res.status, 200);
  assert.equal(res.json?.ok, true);
  assert.equal(res.json?.os, 'SHADOW OS');
  assert.ok(res.json?.time && !Number.isNaN(Date.parse(res.json.time)), 'Expected valid ISO time');
});

test('T1-F1-02: State endpoint reports SHADOW OS system metadata', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());

  const res = await httpJson(`${srv.baseUrl}/api/state`);
  assert.equal(res.status, 200);
  const state = res.json;
  assert.equal(state?.system?.osName, 'SHADOW OS');
  assert.ok(state?.system?.host);
  assert.ok(state?.system?.port);
  assert.ok(state?.system?.nodeVersion);
  assert.ok(state?.system?.platform);
  assert.equal(/\bAgent Orchestrator OS\b/i.test(res.text), false);
});

test('T1-F1-03: HTML document title and server startup banner use SHADOW', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());

  const htmlRes = await fetch(`${srv.baseUrl}/`);
  assert.equal(htmlRes.status, 200);
  const html = await htmlRes.text();
  const titleMatch = html.match(/<title>([\s\S]*?)<\/title>/i);
  assert.ok(titleMatch, 'Expected <title> tag in / HTML');
  assert.match(titleMatch[1], /SHADOW/i);

  const stdout = srv.getStdout();
  assert.match(stdout, /SHADOW OS listening on http:\/\/127\.0\.0\.1:/);
});

test('T1-F1-04: HUD rendered DOM displays SHADOW branding and all 4 bot names', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());
  const browser = await launchBrowser({ width: 1440, height: 900 });
  t.after(() => browser.close());

  await browser.navigate(srv.baseUrl);
  await browser.waitForFunction('document.body.innerText.includes("SHADOW")', { timeoutMs: 6000 });
  const bodyText = await browser.evaluate('document.body.innerText');

  assert.match(bodyText, /\bSHADOW\b/i);
  for (const botName of ['Claude', 'Muse', 'GPT', 'Grok', 'Gemini']) {
    assert.match(bodyText, new RegExp(`\\b${botName}\\b`, 'i'));
  }
  assert.equal(/\bJARVIS\b/i.test(bodyText), false, 'Found forbidden JARVIS branding in HUD');
});

test('T1-F1-05: Preview app HTML uses SHADOW OS branding', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());

  const createRes = await httpJson(`${srv.baseUrl}/api/runs`, {
    method: 'POST',
    body: { goal: 'Verify preview SHADOW branding', stepDelayMs: 15 },
  });
  assert.equal(createRes.status, 201);
  const runId = createRes.json.run.id;

  await waitFor(async () => {
    const st = await httpJson(`${srv.baseUrl}/api/state`);
    const found = st.json?.runs?.find((r) => r.id === runId);
    return found?.status === 'ready' ? found : null;
  });

  const launchRes = await httpJson(`${srv.baseUrl}/api/runs/${runId}/launch`, {
    method: 'POST',
    body: {},
  });
  assert.equal(launchRes.status, 200);

  const previewRes = await fetch(`${srv.baseUrl}/preview/${runId}/`);
  assert.equal(previewRes.status, 200);
  const html = await previewRes.text();
  assert.match(html, /SHADOW/i);
  assert.equal(/\bAgent Orchestrator OS\b/i.test(html), false);
  assert.equal(/\bAntigravity\b/i.test(html), false);
});

// ============================================================================
// F2: Unified 4-Bot Registry, Persistence & Masked Secrets (5 tests)
// ============================================================================

test('T1-F2-01: Canonical 4-bot roster and metadata present', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());

  const res = await httpJson(`${srv.baseUrl}/api/state`);
  assert.equal(res.status, 200);
  const bots = res.json?.bots;
  assert.ok(Array.isArray(bots));
  assert.equal(bots.length, 5);
  assert.deepEqual(
    bots.map((b) => b.id),
    ['claude', 'muse', 'gpt', 'grok', 'gemini']
  );
  assert.deepEqual(
    bots.map((b) => b.name),
    ['Claude', 'Muse', 'GPT', 'Grok', 'Gemini']
  );
  assert.deepEqual(
    bots.map((b) => b.provider),
    ['Anthropic', 'Muse', 'OpenAI', 'xAI', 'Google']
  );
});

test('T1-F2-02: Bot object conforms to Interface Contract schema', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());

  const res = await httpJson(`${srv.baseUrl}/api/state`);
  assert.equal(res.status, 200);
  for (const bot of res.json.bots) {
    assert.ok(typeof bot.executionMode === 'string');
    assert.ok(typeof bot.status === 'string');
    assert.ok(bot.metrics && typeof bot.metrics === 'object');
    for (const key of [
      'requestsTotal',
      'requestsRemaining',
      'requestsLimit',
      'tokensUsed',
      'tokensLimit',
      'errorCount',
      'loadPct',
    ]) {
      assert.equal(typeof bot.metrics[key], 'number', `Missing numeric metrics.${key} on ${bot.id}`);
    }
    assert.ok(bot.config && typeof bot.config === 'object');
    assert.equal(typeof bot.config.temperature, 'number');
    assert.equal(typeof bot.config.maxTokens, 'number');
    assert.equal(typeof bot.config.systemInstructions, 'string');
    assert.equal(typeof bot.config.hasApiKey, 'boolean');
    assert.equal(typeof bot.config.maskedKey, 'string');
    assert.ok(Array.isArray(bot.capabilities));
    assert.ok(Array.isArray(bot.mcpServers));
    assert.ok(Array.isArray(bot.skills));
    assert.ok(Array.isArray(bot.plugins));
    assert.ok(Array.isArray(bot.logs));
  }
});

test('T1-F2-03: Masked API key storage hides raw secret in API responses', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());

  const rawSecret = 'sk-ant-test-99887766';
  const patchRes = await httpJson(`${srv.baseUrl}/api/bots/claude/config`, {
    method: 'PATCH',
    body: { apiKey: rawSecret },
  });
  assert.equal(patchRes.status, 200);
  assert.equal(patchRes.text.includes(rawSecret), false, 'Raw secret leaked in PATCH response');
  assert.equal(patchRes.json?.bot?.config?.hasApiKey, true);
  assert.ok(patchRes.json?.bot?.config?.maskedKey.endsWith('7766'));
  assert.match(patchRes.json?.bot?.config?.maskedKey, /(\.\.\.|\*)/);

  const stateRes = await httpJson(`${srv.baseUrl}/api/state`);
  assert.equal(stateRes.status, 200);
  assert.equal(stateRes.text.includes(rawSecret), false, 'Raw secret leaked in /api/state');
  const claude = stateRes.json.bots.find((b) => b.id === 'claude');
  assert.equal(claude.config.hasApiKey, true);
  assert.ok(claude.config.maskedKey.endsWith('7766'));
});

test('T1-F2-04: Bot config and masked key persist across server restart', async (t) => {
  let srv = await startShadowServer();
  t.after(() => srv?.stop());

  const rawKey = 'sk-proj-abc12345';
  const patchRes = await httpJson(`${srv.baseUrl}/api/bots/gpt/config`, {
    method: 'PATCH',
    body: {
      model: 'gpt-custom',
      apiKey: rawKey,
      systemInstructions: 'Persist check',
    },
  });
  assert.equal(patchRes.status, 200);

  srv = await srv.restart();
  const stateRes = await httpJson(`${srv.baseUrl}/api/state`);
  assert.equal(stateRes.status, 200);
  assert.equal(stateRes.text.includes(rawKey), false, 'Raw secret leaked after restart');

  const gpt = stateRes.json.bots.find((b) => b.id === 'gpt');
  assert.equal(gpt.model, 'gpt-custom');
  assert.equal(gpt.config.systemInstructions, 'Persist check');
  assert.equal(gpt.config.hasApiKey, true);
  assert.ok(gpt.config.maskedKey.endsWith('2345'));
});

test('T1-F2-05: Agents alias stays synchronized with bots', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());

  const res = await httpJson(`${srv.baseUrl}/api/state`);
  assert.equal(res.status, 200);
  assert.ok(Array.isArray(res.json.agents));
  assert.deepEqual(
    res.json.agents.map((a) => a.id),
    res.json.bots.map((b) => b.id)
  );
});

// ============================================================================
// F3: Runtime Probing, Adapters & Rate-Limit Recovery (5 tests)
// ============================================================================

test('T1-F3-01: Runtime probe returns structured detection summary', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());

  const probeRes = await httpJson(`${srv.baseUrl}/api/runtime/probe`, {
    method: 'POST',
    body: {},
  });
  assert.equal(probeRes.status, 200);
  assert.ok(probeRes.json?.runtimeInfo && typeof probeRes.json.runtimeInfo === 'object');

  const stateRes = await httpJson(`${srv.baseUrl}/api/state`);
  for (const bot of stateRes.json.bots) {
    assert.equal(typeof bot.runtimeDetected, 'boolean');
    assert.equal(typeof bot.runtimeDetail, 'string');
  }
});

test('T1-F3-02: Bot probe action updates heartbeat and detection status', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());

  const res = await httpJson(`${srv.baseUrl}/api/bots/muse/action`, {
    method: 'POST',
    body: { action: 'probe' },
  });
  assert.equal(res.status, 200);
  assert.equal(res.json?.bot?.id, 'muse');
  assert.ok(res.json?.state?.bots);
  assert.ok(!Number.isNaN(Date.parse(res.json.bot.lastHeartbeat)));
});

test('T1-F3-03: Individual prompts succeed in default/auto mode for all 4 bots', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());

  for (const id of ['claude', 'muse', 'gpt', 'grok', 'gemini']) {
    const res = await httpJson(`${srv.baseUrl}/api/bots/${id}/prompt`, {
      method: 'POST',
      body: { prompt: `Status ping for ${id}` },
    });
    assert.equal(res.status, 200, `Expected 200 for ${id}, got ${res.status}: ${res.text}`);
    assert.equal(res.json?.result?.botId, id);
    assert.ok(typeof res.json?.result?.output === 'string' && res.json.result.output.length > 0);
    assert.ok(res.json?.result?.latencyMs >= 0);
    assert.ok(res.json?.result?.tokensDelta >= 0);
    assert.ok(res.json?.bot?.metrics?.requestsTotal >= 1);
  }
});

test('T1-F3-04: Mock HTTP live-api adapter sends prompt to configured endpoint', async (t) => {
  const mock = await createMockUpstreamServer();
  t.after(() => mock.close());
  const srv = await startShadowServer();
  t.after(() => srv.stop());

  const cfgRes = await httpJson(`${srv.baseUrl}/api/bots/grok/config`, {
    method: 'PATCH',
    body: {
      endpoint: mock.urls.grok,
      apiKey: 'xai-test-1234',
      executionMode: 'live-api',
    },
  });
  assert.equal(cfgRes.status, 200);

  const promptRes = await httpJson(`${srv.baseUrl}/api/bots/grok/prompt`, {
    method: 'POST',
    body: { prompt: 'Hello mock grok' },
  });
  assert.equal(promptRes.status, 200, promptRes.text);
  assert.match(promptRes.json?.result?.output || '', /Hello mock grok/);

  const reqs = mock.getRequests();
  assert.ok(reqs.length >= 1, 'Expected mock upstream to receive HTTP request');
  const auth = reqs[0].headers.authorization || reqs[0].headers['x-api-key'] || '';
  assert.match(auth, /xai-test-1234/);
});

test('T1-F3-05: Simulate rate-limit and resume transitions bot cleanly', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());

  const simRes = await httpJson(`${srv.baseUrl}/api/bots/claude/action`, {
    method: 'POST',
    body: { action: 'simulate-limit', resetAfterMs: 10000 },
  });
  assert.equal(simRes.status, 200);
  assert.equal(simRes.json?.bot?.status, 'rate_limited');
  assert.ok(simRes.json?.bot?.rateLimitUntil);
  assert.ok(Date.parse(simRes.json.bot.rateLimitUntil) > Date.now() - 1000);

  const resumeRes = await httpJson(`${srv.baseUrl}/api/bots/claude/action`, {
    method: 'POST',
    body: { action: 'resume' },
  });
  assert.equal(resumeRes.status, 200);
  assert.notEqual(resumeRes.json?.bot?.status, 'rate_limited');
  assert.equal(resumeRes.json?.bot?.rateLimitUntil, null);
});

// ============================================================================
// F4: Bot Control APIs & SSE Event Stream (5 tests)
// ============================================================================

test('T1-F4-01: Broadcast dispatches prompt to all 4 bots concurrently', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());

  const res = await httpJson(`${srv.baseUrl}/api/bots/broadcast`, {
    method: 'POST',
    body: { prompt: 'Report mesh readiness' },
  });
  assert.equal(res.status, 200);
  for (const id of ['claude', 'muse', 'gpt', 'grok', 'gemini']) {
    const entry = res.json?.results?.[id];
    assert.ok(entry, `Missing broadcast result for ${id}`);
    assert.equal(entry.botId, id);
    assert.ok(typeof entry.output === 'string' && entry.output.length > 0);
  }
});

test('T1-F4-02: Broadcast supports subset botIds filter', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());

  const beforeState = await httpJson(`${srv.baseUrl}/api/state`);
  const beforeMuse = beforeState.json.bots.find((b) => b.id === 'muse').metrics.requestsTotal;
  const beforeGpt = beforeState.json.bots.find((b) => b.id === 'gpt').metrics.requestsTotal;

  const res = await httpJson(`${srv.baseUrl}/api/bots/broadcast`, {
    method: 'POST',
    body: { prompt: 'Subset ping', botIds: ['claude', 'grok'] },
  });
  assert.equal(res.status, 200);
  assert.deepEqual(Object.keys(res.json.results).sort(), ['claude', 'grok']);

  const afterState = await httpJson(`${srv.baseUrl}/api/state`);
  assert.equal(afterState.json.bots.find((b) => b.id === 'muse').metrics.requestsTotal, beforeMuse);
  assert.equal(afterState.json.bots.find((b) => b.id === 'gpt').metrics.requestsTotal, beforeGpt);
});

test('T1-F4-03: Config endpoint updates model, temperature, maxTokens, and systemInstructions', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());

  const res = await httpJson(`${srv.baseUrl}/api/bots/muse/config`, {
    method: 'PATCH',
    body: {
      model: 'muse-v2',
      temperature: 0.7,
      maxTokens: 4096,
      systemInstructions: 'Be concise',
    },
  });
  assert.equal(res.status, 200);
  assert.equal(res.json?.bot?.model, 'muse-v2');
  assert.equal(res.json?.bot?.config?.temperature, 0.7);
  assert.equal(res.json?.bot?.config?.maxTokens, 4096);
  assert.equal(res.json?.bot?.config?.systemInstructions, 'Be concise');
});

test('T1-F4-04: Bot actions pause, resume, reset-quota, clear-logs behave cleanly', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());

  // Generate a prompt first so logs and quota usage are non-zero
  await httpJson(`${srv.baseUrl}/api/bots/gpt/prompt`, {
    method: 'POST',
    body: { prompt: 'Seed gpt activity' },
  });

  const pauseRes = await httpJson(`${srv.baseUrl}/api/bots/gpt/action`, {
    method: 'POST',
    body: { action: 'pause' },
  });
  assert.equal(pauseRes.status, 200);
  assert.ok(['standby', 'idle'].includes(pauseRes.json.bot.status));

  const resumeRes = await httpJson(`${srv.baseUrl}/api/bots/gpt/action`, {
    method: 'POST',
    body: { action: 'resume' },
  });
  assert.equal(resumeRes.status, 200);
  assert.notEqual(resumeRes.json.bot.status, 'rate_limited');

  const resetRes = await httpJson(`${srv.baseUrl}/api/bots/gpt/action`, {
    method: 'POST',
    body: { action: 'reset-quota' },
  });
  assert.equal(resetRes.status, 200);
  assert.equal(resetRes.json.bot.metrics.requestsRemaining, resetRes.json.bot.metrics.requestsLimit);

  const clearRes = await httpJson(`${srv.baseUrl}/api/bots/gpt/action`, {
    method: 'POST',
    body: { action: 'clear-logs' },
  });
  assert.equal(clearRes.status, 200);
  assert.equal(clearRes.json.bot.logs.length, 0);
});

test('T1-F4-05: SSE /api/events streams initial state and live updates on prompt', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());

  const rawSecret = 'sk-sse-hidden-5511';
  await httpJson(`${srv.baseUrl}/api/bots/claude/config`, {
    method: 'PATCH',
    body: { apiKey: rawSecret },
  });

  const sse = await connectSse(`${srv.baseUrl}/api/events`);
  t.after(() => sse.close());

  assert.match(sse.contentType, /text\/event-stream/);
  const initialStateEvt = await sse.waitForEvent((e) => e.event === 'state' && Array.isArray(e.data?.bots), 4000);
  assert.equal(initialStateEvt.data.bots.length, 5);
  assert.equal(initialStateEvt.rawData.includes(rawSecret), false);

  const countBefore = sse.events.length;
  await httpJson(`${srv.baseUrl}/api/bots/claude/prompt`, {
    method: 'POST',
    body: { prompt: 'SSE live sync ping' },
  });

  const liveEvt = await sse.waitForEvent(
    (e) =>
      sse.events.indexOf(e) >= countBefore &&
      (e.event === 'bot_event' || e.event === 'state') &&
      !e.rawData.includes(rawSecret),
    5000
  );
  assert.ok(liveEvt);
  assert.equal(liveEvt.rawData.includes(rawSecret), false);
});

// ============================================================================
// F5: 7-Zone SHADOW OS HUD Geometry & Layout (5 tests)
// ============================================================================

test('T1-F5-01: Page loads at 1440x900 with zero console or uncaught page errors', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());
  const browser = await launchBrowser({ width: 1440, height: 900 });
  t.after(() => browser.close());

  await browser.navigate(srv.baseUrl);
  await browser.waitForFunction('document.body.innerText.includes("SHADOW")', { timeoutMs: 6000 });
  await delay(300);

  const errs = browser.getErrors();
  assert.deepEqual(errs.consoleErrors, [], 'Console errors detected');
  assert.deepEqual(errs.pageErrors, [], 'Uncaught page errors detected');
  assert.deepEqual(errs.failedNetwork, [], 'Failed HTTP asset requests detected');
});

test('T1-F5-02: All 7 spatial HUD zones occupy expected desktop regions', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());
  const browser = await launchBrowser({ width: 1440, height: 900 });
  t.after(() => browser.close());

  await browser.navigate(srv.baseUrl);
  await browser.waitForFunction('document.body.innerText.includes("SHADOW")', { timeoutMs: 6000 });
  const zonesAudit = await auditHudZones(browser);

  for (const [zoneName, info] of Object.entries(zonesAudit.zones)) {
    assert.equal(info.ok, true, `Zone ${zoneName} failed audit: ${JSON.stringify(info)}`);
  }
});

test('T1-F5-03: Center radial core SVG renders with square proportions and node labels', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());
  const browser = await launchBrowser({ width: 1440, height: 900 });
  t.after(() => browser.close());

  await browser.navigate(srv.baseUrl);
  await browser.waitForFunction('document.body.innerText.includes("SHADOW")', { timeoutMs: 6000 });
  const zonesAudit = await auditHudZones(browser);
  const core = zonesAudit.zones.zone5CenterCore;
  assert.equal(core.ok, true, `Center radial core missing/invalid: ${JSON.stringify(core)}`);
  assert.ok(core.svgs.some((s) => s.textCount >= 4), `Expected radial core node labels in SVG: ${JSON.stringify(core)}`);
});

test('T1-F5-04: Zero text overlap and zero horizontal overflow at 1440x900', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());
  const browser = await launchBrowser({ width: 1440, height: 900 });
  t.after(() => browser.close());

  await browser.navigate(srv.baseUrl);
  await browser.waitForFunction('document.body.innerText.includes("SHADOW")', { timeoutMs: 6000 });
  const layout = await auditHudLayout(browser);

  assert.equal(layout.horizontalOverflow, false, `Horizontal overflow: scrollWidth=${layout.scrollWidth}, innerWidth=${layout.innerWidth}`);
  assert.deepEqual(layout.textCollisions, [], `Text collisions found: ${JSON.stringify(layout.textCollisions)}`);
  assert.deepEqual(layout.clippedElements, [], `Clipped elements found: ${JSON.stringify(layout.clippedElements)}`);
});

test('T1-F5-05: Right panel renders telemetry/status cards for all 4 bots', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());
  const browser = await launchBrowser({ width: 1440, height: 900 });
  t.after(() => browser.close());

  await browser.navigate(srv.baseUrl);
  await browser.waitForFunction('document.body.innerText.includes("Claude") && document.body.innerText.includes("Grok")', { timeoutMs: 6000 });
  const zonesAudit = await auditHudZones(browser);
  assert.deepEqual(zonesAudit.zones.zone6RightPanel.botsFound, ['Claude', 'Muse', 'GPT', 'Grok', 'Gemini']);
});

// ============================================================================
// F6: Interactive HUD Controls, Drawer & Modals (5 tests)
// ============================================================================

test('T1-F6-01: Inline Command Dispatch sends single-bot prompt and updates DOM', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());
  const browser = await launchBrowser({ width: 1440, height: 900 });
  t.after(() => browser.close());

  await browser.navigate(srv.baseUrl);
  await browser.waitForFunction('document.body.innerText.includes("SHADOW")', { timeoutMs: 6000 });

  const beforeBodyText = await browser.evaluate('document.body.innerText');
  const promptText = 'HUD single check';
  await dispatchHudPrompt(browser, { target: 'claude', prompt: promptText });

  const claude = await waitFor(async () => {
    const st = await httpJson(`${srv.baseUrl}/api/state`);
    const found = st.json?.bots?.find((b) => b.id === 'claude');
    return found?.metrics?.requestsTotal >= 1 ? found : null;
  }, 6000);

  const rawSnippet = String(claude.lastResponse || '').trim().slice(0, 24);
  const safeSnippet = rawSnippet.length >= 6 && !beforeBodyText.includes(rawSnippet) ? rawSnippet : '';
  await browser.waitForFunction(
    `(() => {
      const text = document.body.innerText;
      return text.includes(${JSON.stringify(promptText)}) || (${JSON.stringify(safeSnippet)}.length >= 6 && text.includes(${JSON.stringify(safeSnippet)}));
    })()`,
    { timeoutMs: 5000 }
  );
  assert.deepEqual(browser.getErrors().pageErrors, []);
  assert.deepEqual(browser.getErrors().consoleErrors, []);
});

test('T1-F6-02: Inline Command Dispatch supports 4-bot Broadcast from HUD', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());
  const browser = await launchBrowser({ width: 1440, height: 900 });
  t.after(() => browser.close());

  await browser.navigate(srv.baseUrl);
  await browser.waitForFunction('document.body.innerText.includes("SHADOW")', { timeoutMs: 6000 });

  await dispatchHudPrompt(browser, { target: 'all', prompt: 'HUD broadcast check' });

  await waitFor(async () => {
    const st = await httpJson(`${srv.baseUrl}/api/state`);
    return st.json?.bots?.every((b) => b.metrics.requestsTotal >= 1) ? st.json : null;
  }, 7000);

  assert.deepEqual(browser.getErrors().pageErrors, []);
});

test('T1-F6-03: Clicking Bot Card or Config control opens Inspector Drawer with config and masked key inputs', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());
  const browser = await launchBrowser({ width: 1440, height: 900 });
  t.after(() => browser.close());

  await browser.navigate(srv.baseUrl);
  await browser.waitForFunction('document.body.innerText.includes("Muse")', { timeoutMs: 6000 });

  await openBotInspector(browser, 'Muse');
  const hasInputs = await browser.evaluate(`(() => {
    const inputs = Array.from(document.querySelectorAll('input, textarea, select')).filter((el) => {
      const st = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      return st.display !== 'none' && st.visibility !== 'hidden' && r.width > 40;
    });
    return inputs.length >= 2;
  })()`);
  assert.equal(hasInputs, true, 'Expected Inspector Drawer to display configuration inputs');
});

test('T1-F6-04: Category tabs and core/launcher buttons switch views without errors', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());
  const browser = await launchBrowser({ width: 1440, height: 900 });
  t.after(() => browser.close());

  await browser.navigate(srv.baseUrl);
  await browser.waitForFunction('document.body.innerText.includes("SHADOW")', { timeoutMs: 6000 });

  for (const tabLabel of ['CLAUDE', 'REPOS', 'MCP', 'RUNS', 'COMMAND']) {
    const clicked = await browser.evaluate(`((label) => {
      const btns = Array.from(document.querySelectorAll('button, [role="tab"]')).filter((b) => {
        const st = getComputedStyle(b);
        const r = b.getBoundingClientRect();
        return st.display !== 'none' && st.visibility !== 'hidden' && r.width > 5 && r.height > 5;
      });
      const match = btns.find((b) => new RegExp('^' + label + '$', 'i').test((b.innerText || '').trim()));
      if (!match) return false;
      match.click();
      return true;
    })(${JSON.stringify(tabLabel)})`);
    assert.equal(clicked, true, `Expected visible category tab "${tabLabel}"`);
    await delay(80);
  }

  const layout = await auditHudLayout(browser);
  assert.equal(layout.horizontalOverflow, false);
  assert.deepEqual(browser.getErrors().pageErrors, []);
  assert.deepEqual(browser.getErrors().consoleErrors, []);
});

test('T1-F6-05: Repo/Workspace Modal opens and displays repo clone controls', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());
  const browser = await launchBrowser({ width: 1440, height: 900 });
  t.after(() => browser.close());

  await browser.navigate(srv.baseUrl);
  await browser.waitForFunction('document.body.innerText.includes("SHADOW")', { timeoutMs: 6000 });
  await openRepoModal(browser);
  assert.deepEqual(browser.getErrors().pageErrors, []);
});

// ============================================================================
// F7: Multi-Step Runs, Repos & Preview Launcher (5 tests)
// ============================================================================

test('T1-F7-01: Multi-step orchestrated run completes across 4 bots', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());

  const createRes = await httpJson(`${srv.baseUrl}/api/runs`, {
    method: 'POST',
    body: { goal: 'Build telemetry panel', stepDelayMs: 15 },
  });
  assert.equal(createRes.status, 201);
  const runId = createRes.json.run.id;

  const readyRun = await waitFor(async () => {
    const st = await httpJson(`${srv.baseUrl}/api/state`);
    const found = st.json?.runs?.find((r) => r.id === runId);
    return found?.status === 'ready' ? found : null;
  });

  assert.equal(readyRun.steps.length, 5);
  assert.ok(readyRun.steps.every((s) => s.status === 'completed'));
  for (const step of readyRun.steps) {
    assert.ok(['claude', 'muse', 'gpt', 'grok', 'gemini'].includes(step.agentId || step.botId));
  }
});

test('T1-F7-02: Launch run generates preview app and serves /preview/:runId/', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());

  const createRes = await httpJson(`${srv.baseUrl}/api/runs`, {
    method: 'POST',
    body: { goal: 'Telemetry Preview Launch', stepDelayMs: 15 },
  });
  const runId = createRes.json.run.id;

  await waitFor(async () => {
    const st = await httpJson(`${srv.baseUrl}/api/state`);
    const found = st.json?.runs?.find((r) => r.id === runId);
    return found?.status === 'ready' ? found : null;
  });

  const launchRes = await httpJson(`${srv.baseUrl}/api/runs/${runId}/launch`, {
    method: 'POST',
    body: {},
  });
  assert.equal(launchRes.status, 200);
  assert.equal(launchRes.json?.app?.status, 'running');
  assert.equal(launchRes.json?.app?.url, `/preview/${runId}/`);

  const previewRes = await fetch(`${srv.baseUrl}/preview/${runId}/`);
  assert.equal(previewRes.status, 200);
  const html = await previewRes.text();
  assert.match(html, /Telemetry Preview Launch/);
  assert.match(html, /SHADOW/i);
});

test('T1-F7-03: Pause and resume run transitions checkpoint status cleanly', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());

  const createRes = await httpJson(`${srv.baseUrl}/api/runs`, {
    method: 'POST',
    body: { goal: 'Pause resume check', stepDelayMs: 200 },
  });
  assert.equal(createRes.status, 201);
  const runId = createRes.json.run.id;

  const pauseRes = await httpJson(`${srv.baseUrl}/api/runs/${runId}/pause`, {
    method: 'POST',
    body: {},
  });
  assert.equal(pauseRes.status, 200);
  assert.equal(pauseRes.json?.run?.status, 'paused');

  const resumeRes = await httpJson(`${srv.baseUrl}/api/runs/${runId}/resume`, {
    method: 'POST',
    body: {},
  });
  assert.equal(resumeRes.status, 200);

  const readyRun = await waitFor(async () => {
    const st = await httpJson(`${srv.baseUrl}/api/state`);
    const found = st.json?.runs?.find((r) => r.id === runId);
    return found?.status === 'ready' ? found : null;
  }, 8000);
  assert.equal(readyRun.status, 'ready');
});

test('T1-F7-04: Clone local file:// git repository and scan metadata', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());
  const gitRepo = await createTempGitRepo({
    name: 't1-scan-repo',
    files: {
      'package.json': JSON.stringify({ name: 't1-scan-repo' }),
      'README.md': '# Shadow Scan Repo\n',
    },
  });
  t.after(() => gitRepo.cleanup());

  const cloneRes = await httpJson(`${srv.baseUrl}/api/repos/clone`, {
    method: 'POST',
    body: { repoUrl: gitRepo.fileUrl },
  });
  assert.equal(cloneRes.status, 201);
  assert.equal(cloneRes.json?.repo?.status, 'ready');
  assert.equal(cloneRes.json?.repo?.scan?.exists, true);
  assert.ok(cloneRes.json?.repo?.scan?.fileCount >= 2);
});

test('T1-F7-05: List files, pull updates, and delete cloned repo', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());
  const gitRepo = await createTempGitRepo({
    name: 't1-crud-repo',
    files: { 'README.md': '# Initial\n' },
  });
  t.after(() => gitRepo.cleanup());

  const cloneRes = await httpJson(`${srv.baseUrl}/api/repos/clone`, {
    method: 'POST',
    body: { repoUrl: gitRepo.fileUrl },
  });
  assert.equal(cloneRes.status, 201);
  const repoId = cloneRes.json.repo.id;

  const filesRes = await httpJson(`${srv.baseUrl}/api/repos/${repoId}/files`);
  assert.equal(filesRes.status, 200);
  assert.ok(filesRes.json.entries.some((e) => e.name === 'README.md'));

  await gitRepo.commitFile('CHANGELOG.md', 'v1.0.1\n', 'Add changelog');
  const pullRes = await httpJson(`${srv.baseUrl}/api/repos/${repoId}/pull`, {
    method: 'POST',
    body: {},
  });
  assert.equal(pullRes.status, 200);

  const filesAfterPull = await httpJson(`${srv.baseUrl}/api/repos/${repoId}/files`);
  assert.ok(filesAfterPull.json.entries.some((e) => e.name === 'CHANGELOG.md'));

  const delRes = await httpJson(`${srv.baseUrl}/api/repos/${repoId}`, {
    method: 'DELETE',
  });
  assert.equal(delRes.status, 200);

  const stateRes = await httpJson(`${srv.baseUrl}/api/state`);
  assert.equal(stateRes.json.repos.some((r) => r.id === repoId), false);
});

// ============================================================================
// F8: E2E Runner, CLI Tier Filtering & Self-Verification (5 tests)
// ============================================================================

test('T1-F8-01: Runner --dry-run lists all 4 tier files without executing tests', () => {
  const res = spawnSync(process.execPath, [RUNNER_PATH, '--dry-run'], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /tier1-features\.test\.js/);
  assert.match(res.stdout, /tier2-boundaries\.test\.js/);
  assert.match(res.stdout, /tier3-combinations\.test\.js/);
  assert.match(res.stdout, /tier4-scenarios\.test\.js/);
});

test('T1-F8-02: Runner --tier 2 --dry-run selects only Tier 2', () => {
  const res = spawnSync(process.execPath, [RUNNER_PATH, '--tier', '2', '--dry-run'], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /tier2-boundaries\.test\.js/);
  assert.equal(res.stdout.includes('tier1-features.test.js'), false);
  assert.equal(res.stdout.includes('tier3-combinations.test.js'), false);
  assert.equal(res.stdout.includes('tier4-scenarios.test.js'), false);
});

test('T1-F8-03: Runner --self-test executes harness diagnostics and passes', () => {
  const res = spawnSync(process.execPath, [RUNNER_PATH, '--self-test'], { encoding: 'utf8' });
  assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
  assert.match(res.stdout, /Self-Test 1/);
});

test('T1-F8-04: Server harness isolates state inside temp directory', async (t) => {
  const workspaceDataDir = path.join(WORKSPACE_ROOT, 'data');
  const workspaceDataExisted = fs.existsSync(workspaceDataDir);
  const workspaceStatePath = path.join(workspaceDataDir, 'orchestrator-state.json');
  const beforeMtime = fs.existsSync(workspaceStatePath) ? fs.statSync(workspaceStatePath).mtimeMs : null;

  const srv = await startShadowServer();
  t.after(() => srv.stop());

  await httpJson(`${srv.baseUrl}/api/bots/claude/config`, {
    method: 'PATCH',
    body: { systemInstructions: 'Isolated temp test' },
  });

  const st = await httpJson(`${srv.baseUrl}/api/state`);
  assert.equal(st.status, 200);
  if (st.json?.persistencePath) {
    const realPersist = fs.existsSync(st.json.persistencePath)
      ? fs.realpathSync(st.json.persistencePath)
      : path.resolve(st.json.persistencePath);
    const realRoot = fs.realpathSync(srv.dirs.root);
    assert.ok(
      realPersist.startsWith(realRoot + path.sep) || realPersist === realRoot,
      `Expected persistencePath inside ${realRoot}, got ${realPersist}`
    );
  }
  assert.ok(fs.existsSync(path.join(srv.dirs.dataDir, 'orchestrator-state.json')));

  if (!workspaceDataExisted) {
    assert.equal(fs.existsSync(workspaceDataDir), false, 'Harness leaked data/ into workspace');
  } else if (beforeMtime !== null) {
    assert.equal(fs.statSync(workspaceStatePath).mtimeMs, beforeMtime, 'Harness modified workspace state file');
  }
});

test('T1-F8-05: Harness cleans up temp files and child server PIDs on teardown', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());
  const rootDir = srv.dirs.root;
  const childPid = srv.process.pid;
  assert.ok(fs.existsSync(rootDir));
  assert.ok(childPid > 0);

  const browser = await launchBrowser({ transport: 'pipe', width: 1280, height: 800 });
  t.after(() => browser.close());
  const profileDir = browser.userDataDir;
  assert.ok(fs.existsSync(profileDir));

  await browser.close();
  await srv.stop();

  assert.equal(fs.existsSync(rootDir), false, 'Temp server dir should be removed');
  assert.equal(fs.existsSync(profileDir), false, 'Temp browser profile dir should be removed');
  assert.notEqual(srv.process.exitCode === null && srv.process.signalCode === null, true);

  // Confirm forbidden-term helper has no false positives on clean text
  assert.deepEqual(findForbiddenLegacyTerms('SHADOW OS balance comparison'), []);
});
