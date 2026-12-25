import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { runE2e } from './run-e2e.js';
import {
  allocateFreePort,
  createIsolatedDirs,
  startShadowServer,
  createMockUpstreamServer,
  connectSse,
  httpJson,
  waitFor,
  delay,
} from './helpers/server-harness.js';
import { discoverBrowserBinary, launchBrowser } from './helpers/browser-harness.js';
import {
  auditHudZones,
  auditHudLayout,
  dispatchHudPrompt,
  openBotInspector,
  openRepoModal,
  closeActiveOverlay,
  findForbiddenLegacyTerms,
} from './helpers/hud-audit.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const RUNNER_PATH = path.resolve(__dirname, 'run-e2e.js');

// ============================================================================
// F1: Branding & Forbidden-Word Boundaries (5 tests)
// ============================================================================

test('T2-F1-01: Comprehensive forbidden legacy word scan on HUD DOM', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());
  const browser = await launchBrowser({ width: 1440, height: 900 });
  t.after(() => browser.close());

  await browser.navigate(srv.baseUrl);
  await browser.waitForFunction('document.body.innerText.includes("SHADOW")', { timeoutMs: 6000 });
  const title = await browser.evaluate('document.title');
  const bodyText = await browser.evaluate('document.body.innerText');

  const titleHits = findForbiddenLegacyTerms(title);
  const bodyHits = findForbiddenLegacyTerms(bodyText);
  assert.deepEqual(titleHits, [], `Forbidden words in document.title: ${JSON.stringify(titleHits)}`);
  assert.deepEqual(bodyHits, [], `Forbidden words in HUD DOM: ${JSON.stringify(bodyHits)}`);
});

test('T2-F1-02: Forbidden legacy word scan across /api/state and /api/health', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());

  const health = await httpJson(`${srv.baseUrl}/api/health`);
  const state = await httpJson(`${srv.baseUrl}/api/state`);
  assert.equal(health.status, 200);
  assert.equal(state.status, 200);

  assert.deepEqual(findForbiddenLegacyTerms(health.text), []);
  assert.deepEqual(findForbiddenLegacyTerms(state.text), []);
});

test('T2-F1-03: Forbidden legacy word scan on generated preview HTML', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());

  const createRes = await httpJson(`${srv.baseUrl}/api/runs`, {
    method: 'POST',
    body: { goal: 'Clean SHADOW Preview Check', stepDelayMs: 15 },
  });
  const runId = createRes.json.run.id;

  await waitFor(async () => {
    const st = await httpJson(`${srv.baseUrl}/api/state`);
    const found = st.json?.runs?.find((r) => r.id === runId);
    return found?.status === 'ready' ? found : null;
  });

  await httpJson(`${srv.baseUrl}/api/runs/${runId}/launch`, { method: 'POST', body: {} });
  const previewRes = await fetch(`${srv.baseUrl}/preview/${runId}/`);
  assert.equal(previewRes.status, 200);
  const html = await previewRes.text();

  assert.deepEqual(findForbiddenLegacyTerms(html), []);
  assert.equal(/\b(claude-code|codex|ollama)\b/i.test(html), false, 'Legacy bot IDs found in preview HTML');
});

test('T2-F1-04: XSS/HTML injection in run goal escaped in preview app', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());
  const browser = await launchBrowser({ width: 1280, height: 800 });
  t.after(() => browser.close());

  const payloadGoal = '<script>window.__xss=1</script>SHADOW';
  const createRes = await httpJson(`${srv.baseUrl}/api/runs`, {
    method: 'POST',
    body: { goal: payloadGoal, stepDelayMs: 15 },
  });
  assert.equal(createRes.status, 201);
  const runId = createRes.json.run.id;

  await waitFor(async () => {
    const st = await httpJson(`${srv.baseUrl}/api/state`);
    const found = st.json?.runs?.find((r) => r.id === runId);
    return found?.status === 'ready' ? found : null;
  });

  await httpJson(`${srv.baseUrl}/api/runs/${runId}/launch`, { method: 'POST', body: {} });
  await browser.navigate(`${srv.baseUrl}/preview/${runId}/`);

  const xssFlag = await browser.evaluate('window.__xss');
  const previewText = await browser.evaluate('document.body.innerText');
  assert.equal(xssFlag, undefined, 'XSS payload executed in preview HTML');
  assert.match(previewText, /SHADOW/);
  assert.deepEqual(browser.getErrors().pageErrors, []);
});

test('T2-F1-05: Static path traversal outside public/ blocked', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());

  const res1 = await fetch(`${srv.baseUrl}/../../package.json`);
  const text1 = await res1.text();
  assert.equal(text1.includes('"agent-orchestrator-os"'), false, 'Leaked package.json via traversal');

  const res2 = await fetch(`${srv.baseUrl}/%2e%2e/server.js`);
  const text2 = await res2.text();
  assert.equal(text2.includes('createOrchestratorServer'), false, 'Leaked server.js via encoded traversal');
});

// ============================================================================
// F2: Bot Registry, Config & Secret Masking Boundaries (5 tests)
// ============================================================================

test('T2-F2-01: Unknown bot ID returns 404 across endpoints', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());

  const r1 = await httpJson(`${srv.baseUrl}/api/bots/unknown-bot/prompt`, {
    method: 'POST',
    body: { prompt: 'hello' },
  });
  const r2 = await httpJson(`${srv.baseUrl}/api/bots/unknown-bot/config`, {
    method: 'PATCH',
    body: { model: 'x' },
  });
  const r3 = await httpJson(`${srv.baseUrl}/api/bots/unknown-bot/action`, {
    method: 'POST',
    body: { action: 'probe' },
  });

  for (const res of [r1, r2, r3]) {
    assert.equal(res.status, 404);
    assert.ok(typeof res.json?.error === 'string' && res.json.error.length > 0);
  }
});

test('T2-F2-02: Clearing apiKey with empty string resets secret state', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());

  const rawKey = 'sk-secret-9999';
  const setRes = await httpJson(`${srv.baseUrl}/api/bots/claude/config`, {
    method: 'PATCH',
    body: { apiKey: rawKey },
  });
  assert.equal(setRes.status, 200);
  assert.equal(setRes.json.bot.config.hasApiKey, true);

  const clearRes = await httpJson(`${srv.baseUrl}/api/bots/claude/config`, {
    method: 'PATCH',
    body: { apiKey: '' },
  });
  assert.equal(clearRes.status, 200);
  assert.equal(clearRes.json.bot.config.hasApiKey, false);
  assert.equal(clearRes.json.bot.config.maskedKey, '');

  const stateRes = await httpJson(`${srv.baseUrl}/api/state`);
  assert.equal(stateRes.text.includes(rawKey), false);
});

test('T2-F2-03: Short 4-char and long 128-char apiKey masking never leaks raw key', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());

  const shortKey = 'abcd';
  const rShort = await httpJson(`${srv.baseUrl}/api/bots/gpt/config`, {
    method: 'PATCH',
    body: { apiKey: shortKey },
  });
  assert.equal(rShort.status, 200);
  assert.equal(rShort.json.bot.config.hasApiKey, true);
  assert.notEqual(rShort.json.bot.config.maskedKey, shortKey);

  const longKey = `sk-${'x'.repeat(125)}`;
  const rLong = await httpJson(`${srv.baseUrl}/api/bots/gpt/config`, {
    method: 'PATCH',
    body: { apiKey: longKey },
  });
  assert.equal(rLong.status, 200);
  assert.equal(rLong.json.bot.config.hasApiKey, true);
  assert.notEqual(rLong.json.bot.config.maskedKey, longKey);
  assert.equal(rLong.text.includes(longKey), false);

  const stateRes = await httpJson(`${srv.baseUrl}/api/state`);
  assert.equal(stateRes.text.includes(longKey), false);
});

test('T2-F2-04: Temperature and maxTokens boundary clamping/validation', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());

  const validBounds = await httpJson(`${srv.baseUrl}/api/bots/gpt/config`, {
    method: 'PATCH',
    body: { temperature: 0, maxTokens: 1 },
  });
  assert.equal(validBounds.status, 200);
  assert.equal(validBounds.json.bot.config.temperature, 0);
  assert.equal(validBounds.json.bot.config.maxTokens, 1);

  const negRes = await httpJson(`${srv.baseUrl}/api/bots/gpt/config`, {
    method: 'PATCH',
    body: { temperature: -5, maxTokens: -10 },
  });
  assert.ok([200, 400].includes(negRes.status));
  if (negRes.status === 200) {
    assert.ok(negRes.json.bot.config.temperature >= 0 && negRes.json.bot.config.temperature <= 2);
    assert.ok(negRes.json.bot.config.maxTokens >= 1);
  }

  const highRes = await httpJson(`${srv.baseUrl}/api/bots/gpt/config`, {
    method: 'PATCH',
    body: { temperature: 99 },
  });
  assert.ok([200, 400].includes(highRes.status));
  if (highRes.status === 200) {
    assert.ok(highRes.json.bot.config.temperature >= 0 && highRes.json.bot.config.temperature <= 2);
  }
});

test('T2-F2-05: Invalid executionMode or whitespace-only model rejected or ignored safely', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());

  const before = (await httpJson(`${srv.baseUrl}/api/state`)).json.bots.find((b) => b.id === 'grok');
  const res = await httpJson(`${srv.baseUrl}/api/bots/grok/config`, {
    method: 'PATCH',
    body: { executionMode: 'invalid-mode', model: '   ' },
  });

  assert.ok([200, 400].includes(res.status));
  const after = (await httpJson(`${srv.baseUrl}/api/state`)).json.bots.find((b) => b.id === 'grok');
  assert.ok(['auto', 'live-api', 'live-cli', 'local-app', 'standby'].includes(after.executionMode));
  assert.ok(after.model.trim().length > 0);
  if (res.status === 200) {
    assert.equal(after.model, before.model);
  }
});

// ============================================================================
// F3: Probing, Adapters & Rate-Limit Boundaries (5 tests)
// ============================================================================

test('T2-F3-01: Prompt rejected with 429 while bot is rate_limited', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());

  await httpJson(`${srv.baseUrl}/api/bots/claude/action`, {
    method: 'POST',
    body: { action: 'simulate-limit', resetAfterMs: 30000 },
  });

  const promptRes = await httpJson(`${srv.baseUrl}/api/bots/claude/prompt`, {
    method: 'POST',
    body: { prompt: 'Should fail while rate_limited' },
  });
  assert.equal(promptRes.status, 429);
  assert.ok(promptRes.json?.error);

  const stateRes = await httpJson(`${srv.baseUrl}/api/state`);
  const claude = stateRes.json.bots.find((b) => b.id === 'claude');
  assert.equal(claude.status, 'rate_limited');
});

test('T2-F3-02: Live upstream returning HTTP 429 triggers rate_limited state', async (t) => {
  const mock = await createMockUpstreamServer();
  t.after(() => mock.close());
  const srv = await startShadowServer();
  t.after(() => srv.stop());

  mock.queueResponse('/openai/v1/chat/completions', {
    status: 429,
    headers: { 'Retry-After': '5' },
    body: { error: { message: 'Upstream 429 rate limit' } },
  });

  await httpJson(`${srv.baseUrl}/api/bots/gpt/config`, {
    method: 'PATCH',
    body: { endpoint: mock.urls.gpt, apiKey: 'sk-test-429', executionMode: 'live-api' },
  });

  const res = await httpJson(`${srv.baseUrl}/api/bots/gpt/prompt`, {
    method: 'POST',
    body: { prompt: 'Trigger 429' },
  });
  assert.equal(res.status, 429);

  const stateRes = await httpJson(`${srv.baseUrl}/api/state`);
  const gpt = stateRes.json.bots.find((b) => b.id === 'gpt');
  assert.equal(gpt.status, 'rate_limited');
  assert.ok(gpt.rateLimitUntil);
});

test('T2-F3-03: Live upstream returning HTTP 500 or unreachable port fails cleanly without crashing server', async (t) => {
  const unusedPort = await allocateFreePort();
  const srv = await startShadowServer();
  t.after(() => srv.stop());

  await httpJson(`${srv.baseUrl}/api/bots/muse/config`, {
    method: 'PATCH',
    body: { endpoint: `http://127.0.0.1:${unusedPort}/api/chat`, executionMode: 'live-api' },
  });

  const res = await httpJson(`${srv.baseUrl}/api/bots/muse/prompt`, {
    method: 'POST',
    body: { prompt: 'Unreachable endpoint' },
  });
  assert.ok(res.status >= 400 || res.json?.bot?.metrics?.errorCount >= 1);

  const health = await httpJson(`${srv.baseUrl}/api/health`);
  assert.equal(health.status, 200);
  assert.equal(health.json?.ok, true);
});

test('T2-F3-04: Broadcast skips/reports rate-limited bot without aborting healthy bots', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());

  await httpJson(`${srv.baseUrl}/api/bots/grok/action`, {
    method: 'POST',
    body: { action: 'simulate-limit', resetAfterMs: 15000 },
  });

  const res = await httpJson(`${srv.baseUrl}/api/bots/broadcast`, {
    method: 'POST',
    body: { prompt: 'Partial mesh check' },
  });
  assert.equal(res.status, 200);
  for (const healthy of ['claude', 'muse', 'gpt']) {
    const entry = res.json?.results?.[healthy];
    assert.ok(entry && typeof entry.output === 'string' && entry.output.length > 0, `Expected output for ${healthy}`);
  }
  const grokEntry = res.json?.results?.grok;
  assert.ok(grokEntry && (grokEntry.error || grokEntry.status === 'rate_limited' || grokEntry.rateLimited));
});

test('T2-F3-05: Invalid action name returns 400', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());

  const res = await httpJson(`${srv.baseUrl}/api/bots/claude/action`, {
    method: 'POST',
    body: { action: 'self-destruct' },
  });
  assert.equal(res.status, 400);
  assert.ok(res.json?.error);
});

// ============================================================================
// F4: Bot Control API & SSE Edge Cases (5 tests)
// ============================================================================

test('T2-F4-01: Missing, empty, and whitespace-only prompt rejected with 400', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());

  for (const payload of [{}, { prompt: '' }, { prompt: '   \n\t  ' }]) {
    const res = await httpJson(`${srv.baseUrl}/api/bots/claude/prompt`, {
      method: 'POST',
      body: payload,
    });
    assert.equal(res.status, 400, `Expected 400 for payload ${JSON.stringify(payload)}`);
    assert.ok(res.json?.error);
  }
});

test('T2-F4-02: Malformed JSON body returns 400 across POST/PATCH routes', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());

  const targets = [
    { method: 'POST', url: `${srv.baseUrl}/api/bots/claude/prompt` },
    { method: 'PATCH', url: `${srv.baseUrl}/api/bots/claude/config` },
    { method: 'POST', url: `${srv.baseUrl}/api/runs` },
  ];

  for (const target of targets) {
    const res = await httpJson(target.url, {
      method: target.method,
      rawBody: '{bad json',
    });
    assert.equal(res.status, 400, `Expected 400 for malformed JSON on ${target.url}`);
    assert.ok(res.json?.error);
  }
});

test('T2-F4-03: Broadcast with empty prompt or empty botIds rejected cleanly', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());

  const emptyPrompt = await httpJson(`${srv.baseUrl}/api/bots/broadcast`, {
    method: 'POST',
    body: { prompt: '   ' },
  });
  assert.equal(emptyPrompt.status, 400);

  const emptyBots = await httpJson(`${srv.baseUrl}/api/bots/broadcast`, {
    method: 'POST',
    body: { prompt: 'hi', botIds: [] },
  });
  assert.ok([200, 400].includes(emptyBots.status));
});

test('T2-F4-04: Broadcast containing an unknown botId rejects with 404 or 400', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());

  const res = await httpJson(`${srv.baseUrl}/api/bots/broadcast`, {
    method: 'POST',
    body: { prompt: 'hi', botIds: ['claude', 'nonexistent'] },
  });
  assert.ok([400, 404].includes(res.status), `Expected 400 or 404, got ${res.status}`);
  assert.ok(res.json?.error);
});

test('T2-F4-05: Abruptly closing an SSE client does not leak or crash subsequent broadcasts', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());
  const sseDrop = await connectSse(`${srv.baseUrl}/api/events`);
  t.after(() => sseDrop.close());
  const sseKeep = await connectSse(`${srv.baseUrl}/api/events`);
  t.after(() => sseKeep.close());

  await sseDrop.waitForEvent((e) => e.event === 'state', 3000);
  await sseKeep.waitForEvent((e) => e.event === 'state', 3000);
  await sseDrop.close();
  await delay(100);

  const countBefore = sseKeep.events.length;
  const promptRes = await httpJson(`${srv.baseUrl}/api/bots/muse/prompt`, {
    method: 'POST',
    body: { prompt: 'After SSE drop' },
  });
  assert.equal(promptRes.status, 200);

  const evt = await sseKeep.waitForEvent((e) => sseKeep.events.indexOf(e) >= countBefore, 4000);
  assert.ok(evt);

  const st = await httpJson(`${srv.baseUrl}/api/state`);
  assert.equal(st.status, 200);
  assert.equal(st.json.system.sseClients, 1);
});

// ============================================================================
// F5: HUD Geometry, Responsive Desktop & Overflow Boundaries (5 tests)
// ============================================================================

test('T2-F5-01: Minimum desktop viewport 1280x800 has zero overlap and zero horizontal overflow', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());
  const browser = await launchBrowser({ width: 1280, height: 800 });
  t.after(() => browser.close());

  await browser.navigate(srv.baseUrl);
  await browser.waitForFunction('document.body.innerText.includes("SHADOW")', { timeoutMs: 6000 });
  await browser.setViewport(1280, 800);
  await delay(150);

  const zones = await auditHudZones(browser);
  for (const [k, v] of Object.entries(zones.zones)) {
    assert.equal(v.ok, true, `1280x800 zone ${k} failed: ${JSON.stringify(v)}`);
  }

  const layout = await auditHudLayout(browser);
  assert.equal(layout.horizontalOverflow, false, `scrollWidth=${layout.scrollWidth}`);
  assert.deepEqual(layout.textCollisions, []);
  assert.deepEqual(browser.getErrors().consoleErrors, []);
});

test('T2-F5-02: Standard desktop viewport 1440x900 has zero clipped controls or overlapping SVG labels', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());
  const browser = await launchBrowser({ width: 1440, height: 900 });
  t.after(() => browser.close());

  await browser.navigate(srv.baseUrl);
  await browser.waitForFunction('document.body.innerText.includes("SHADOW")', { timeoutMs: 6000 });

  const layout = await auditHudLayout(browser);
  assert.equal(layout.horizontalOverflow, false);
  assert.deepEqual(layout.svgCollisions, [], `SVG collisions: ${JSON.stringify(layout.svgCollisions)}`);
  assert.deepEqual(layout.clippedElements, [], `Clipped controls: ${JSON.stringify(layout.clippedElements)}`);
});

test('T2-F5-03: Long unspaced 600-char prompt does not break HUD grid or cause horizontal overflow', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());
  const browser = await launchBrowser({ width: 1440, height: 900 });
  t.after(() => browser.close());

  await browser.navigate(srv.baseUrl);
  await browser.waitForFunction('document.body.innerText.includes("SHADOW")', { timeoutMs: 6000 });

  const longPrompt = 'A'.repeat(600);
  await httpJson(`${srv.baseUrl}/api/bots/claude/prompt`, {
    method: 'POST',
    body: { prompt: longPrompt },
  });
  await delay(350);

  for (const [w, h] of [
    [1440, 900],
    [1280, 800],
  ]) {
    await browser.setViewport(w, h);
    await delay(150);
    const layout = await auditHudLayout(browser);
    assert.equal(layout.horizontalOverflow, false, `Overflow at ${w}x${h} with 600-char prompt`);
    assert.deepEqual(layout.textCollisions, [], `Collisions at ${w}x${h} with 600-char prompt`);
  }
});

test('T2-F5-04: Long bot output (2000 chars) clamps/scrolls cleanly inside feed and queue', async (t) => {
  const mock = await createMockUpstreamServer();
  t.after(() => mock.close());
  const srv = await startShadowServer();
  t.after(() => srv.stop());
  const browser = await launchBrowser({ width: 1440, height: 900 });
  t.after(() => browser.close());

  const hugeOutput = 'LONGTOKEN_' + 'Z'.repeat(2000);
  mock.queueResponse('/v1/messages', {
    status: 200,
    body: {
      id: 'msg_long',
      type: 'message',
      role: 'assistant',
      content: [{ type: 'text', text: hugeOutput }],
      usage: { input_tokens: 10, output_tokens: 400 },
    },
  });

  await httpJson(`${srv.baseUrl}/api/bots/claude/config`, {
    method: 'PATCH',
    body: { endpoint: mock.urls.claude, apiKey: 'sk-ant-long', executionMode: 'live-api' },
  });

  await browser.navigate(srv.baseUrl);
  await browser.waitForFunction('document.body.innerText.includes("SHADOW")', { timeoutMs: 6000 });

  await httpJson(`${srv.baseUrl}/api/bots/claude/prompt`, {
    method: 'POST',
    body: { prompt: 'Return 2000 chars' },
  });
  await delay(400);

  const layout = await auditHudLayout(browser);
  assert.equal(layout.horizontalOverflow, false);
  assert.deepEqual(layout.textCollisions, []);
});

test('T2-F5-05: High-volume activity (25 rapid prompts) keeps HUD responsive and bounded', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());
  const browser = await launchBrowser({ width: 1440, height: 900 });
  t.after(() => browser.close());

  await browser.navigate(srv.baseUrl);
  await browser.waitForFunction('document.body.innerText.includes("SHADOW")', { timeoutMs: 6000 });

  const bots = ['claude', 'muse', 'gpt', 'grok', 'gemini'];
  for (let i = 0; i < 25; i += 1) {
    const id = bots[i % bots.length];
    const res = await httpJson(`${srv.baseUrl}/api/bots/${id}/prompt`, {
      method: 'POST',
      body: { prompt: `Burst prompt #${i + 1}` },
    });
    assert.equal(res.status, 200);
  }
  await delay(400);

  const layout = await auditHudLayout(browser);
  assert.equal(layout.horizontalOverflow, false);
  assert.deepEqual(layout.textCollisions, []);
  assert.deepEqual(browser.getErrors().pageErrors, []);
});

// ============================================================================
// F6: Interactive HUD Edge Cases (5 tests)
// ============================================================================

test('T2-F6-01: Submitting empty/whitespace prompt in HUD input is safely blocked', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());
  const browser = await launchBrowser({ width: 1440, height: 900 });
  t.after(() => browser.close());

  await browser.navigate(srv.baseUrl);
  await browser.waitForFunction('document.body.innerText.includes("SHADOW")', { timeoutMs: 6000 });

  const beforeTotal = (await httpJson(`${srv.baseUrl}/api/state`)).json.bots.reduce(
    (sum, b) => sum + b.metrics.requestsTotal,
    0
  );

  await dispatchHudPrompt(browser, { target: 'claude', prompt: '   ' });
  await delay(250);

  const afterTotal = (await httpJson(`${srv.baseUrl}/api/state`)).json.bots.reduce(
    (sum, b) => sum + b.metrics.requestsTotal,
    0
  );
  assert.equal(afterTotal, beforeTotal, 'Whitespace prompt should not execute a bot request');
  assert.deepEqual(browser.getErrors().pageErrors, []);
});

test('T2-F6-02: Typing in HUD prompt input is not wiped out by background SSE events', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());
  const browser = await launchBrowser({ width: 1440, height: 900 });
  t.after(() => browser.close());

  await browser.navigate(srv.baseUrl);
  await browser.waitForFunction('document.body.innerText.includes("SHADOW")', { timeoutMs: 6000 });

  await browser.evaluate(`(() => {
    const inputs = Array.from(document.querySelectorAll('textarea, input[type="text"], input:not([type])')).filter((el) => {
      const st = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      return st.display !== 'none' && st.visibility !== 'hidden' && r.width > 40;
    });
    const el = inputs.find((i) => /prompt|command|dispatch|message/i.test((i.placeholder || '') + ' ' + (i.id || ''))) || inputs[0];
    if (!el) throw new Error('No prompt input');
    el.setAttribute('data-e2e-draft', '1');
  })()`);

  await browser.type('[data-e2e-draft="1"]', 'Drafting command', { clear: true });

  // Trigger background SSE state broadcasts
  await httpJson(`${srv.baseUrl}/api/bots/muse/action`, { method: 'POST', body: { action: 'probe' } });
  await delay(750);
  await httpJson(`${srv.baseUrl}/api/bots/gpt/action`, { method: 'POST', body: { action: 'probe' } });
  await delay(750);

  const retained = await browser.evaluate('document.querySelector(\'[data-e2e-draft="1"]\').value');
  assert.equal(retained, 'Drafting command', 'Background SSE wiped prompt input draft');
});

test('T2-F6-03: Inspector Drawer masks API key input and hides raw secret after save', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());
  const browser = await launchBrowser({ width: 1440, height: 900 });
  t.after(() => browser.close());

  const rawKey = 'sk-ui-secret-4321';
  await browser.navigate(srv.baseUrl);
  await browser.waitForFunction('document.body.innerText.includes("Claude")', { timeoutMs: 6000 });

  await openBotInspector(browser, 'Claude');

  const typed = await browser.evaluate(`((secret) => {
    const overlays = Array.from(document.querySelectorAll('[role="dialog"], [aria-modal="true"], aside, dialog, .drawer, .inspector, .modal'))
      .filter((el) => getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().width > 120);
    const root = overlays[0] || document;
    const keyInput = Array.from(root.querySelectorAll('input')).find((inp) => {
      const hint = (inp.name || '') + ' ' + (inp.placeholder || '') + ' ' + (inp.getAttribute('aria-label') || '') + ' ' + (inp.id || '');
      return inp.type === 'password' || (inp.type !== 'number' && /api[-_ ]?key|secret|auth[-_ ]?token/i.test(hint));
    });
    if (!keyInput) return false;
    keyInput.setAttribute('data-e2e-apikey', '1');
    const saveBtn = Array.from(root.querySelectorAll('button')).find((b) => /save|apply|update/i.test(b.innerText || ''));
    if (!saveBtn) return false;
    saveBtn.setAttribute('data-e2e-savecfg', '1');
    return true;
  })(${JSON.stringify(rawKey)})`);
  assert.equal(typed, true, 'Expected API key input and Save button in Inspector Drawer');

  await browser.type('[data-e2e-apikey="1"]', rawKey, { clear: true });
  await browser.click('[data-e2e-savecfg="1"]');
  await waitFor(async () => {
    const st = await httpJson(`${srv.baseUrl}/api/state`);
    const claude = st.json?.bots?.find((b) => b.id === 'claude');
    return claude?.config?.hasApiKey === true ? claude : null;
  }, 6000);

  await browser.navigate(srv.baseUrl);
  await browser.waitForFunction('document.body.innerText.includes("Claude")', { timeoutMs: 6000 });
  await openBotInspector(browser, 'Claude');

  const domDump = await browser.evaluate(`(() => {
    const vals = Array.from(document.querySelectorAll('input, textarea')).map((el) => el.value || '').join(' ');
    return document.body.innerText + ' ' + vals;
  })()`);
  assert.equal(domDump.includes(rawKey), false, 'Raw API key exposed in DOM after reload');
});

test('T2-F6-04: Opening and closing Inspector Drawer and Repo Modal leaves clean DOM', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());
  const browser = await launchBrowser({ width: 1440, height: 900 });
  t.after(() => browser.close());

  await browser.navigate(srv.baseUrl);
  await browser.waitForFunction('document.body.innerText.includes("SHADOW")', { timeoutMs: 6000 });

  await openBotInspector(browser, 'Claude');
  await closeActiveOverlay(browser);

  await openRepoModal(browser);
  await closeActiveOverlay(browser);

  const layout = await auditHudLayout(browser);
  assert.equal(layout.horizontalOverflow, false);
  assert.deepEqual(layout.textCollisions, []);
  assert.deepEqual(browser.getErrors().pageErrors, []);
});

test('T2-F6-05: Rate-limited bot card in HUD displays cooldown state without breaking card bounds', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());
  const browser = await launchBrowser({ width: 1280, height: 800 });
  t.after(() => browser.close());

  await browser.navigate(srv.baseUrl);
  await browser.waitForFunction('document.body.innerText.includes("Grok")', { timeoutMs: 6000 });

  await httpJson(`${srv.baseUrl}/api/bots/grok/action`, {
    method: 'POST',
    body: { action: 'simulate-limit', resetAfterMs: 12000 },
  });

  await browser.waitForFunction(
    '/rate|limit|429|cooldown|wait/i.test(document.body.innerText)',
    { timeoutMs: 5000 }
  );

  const layout = await auditHudLayout(browser);
  assert.equal(layout.horizontalOverflow, false);
  assert.deepEqual(layout.textCollisions, []);
});

// ============================================================================
// F7: Runs, Repos & Preview Boundaries (5 tests)
// ============================================================================

test('T2-F7-01: Unknown run ID returns 404 on pause, resume, simulate-limit, launch, and preview', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());

  for (const action of ['pause', 'resume', 'simulate-limit', 'launch']) {
    const res = await httpJson(`${srv.baseUrl}/api/runs/run-missing/${action}`, {
      method: 'POST',
      body: {},
    });
    assert.equal(res.status, 404, `Expected 404 for ${action} on missing run`);
  }

  const prevRes = await fetch(`${srv.baseUrl}/preview/run-missing/`);
  assert.equal(prevRes.status, 404);
});

test('T2-F7-02: Empty/whitespace goal on POST /api/runs returns 400', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());

  const res = await httpJson(`${srv.baseUrl}/api/runs`, {
    method: 'POST',
    body: { goal: '   ' },
  });
  assert.equal(res.status, 400);
  assert.ok(res.json?.error);
});

test('T2-F7-03: Unsafe/non-GitHub repo URLs rejected with 400', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());

  for (const badUrl of ['https://evil.example.com/a/b', 'http://github.com/a/b', '']) {
    const res = await httpJson(`${srv.baseUrl}/api/repos/clone`, {
      method: 'POST',
      body: { repoUrl: badUrl },
    });
    assert.equal(res.status, 400, `Expected 400 for repoUrl "${badUrl}"`);
  }

  const stateRes = await httpJson(`${srv.baseUrl}/api/state`);
  assert.equal(stateRes.json.repos.length, 0);
});

test('T2-F7-04: Unknown repo ID returns 404 on files, pull, and delete', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());

  const fRes = await httpJson(`${srv.baseUrl}/api/repos/repo-missing/files`);
  const pRes = await httpJson(`${srv.baseUrl}/api/repos/repo-missing/pull`, { method: 'POST', body: {} });
  const dRes = await httpJson(`${srv.baseUrl}/api/repos/repo-missing`, { method: 'DELETE' });

  assert.equal(fRes.status, 404);
  assert.equal(pRes.status, 404);
  assert.equal(dRes.status, 404);
});

test('T2-F7-05: Preview path traversal /preview/:runId/%2e%2e/%2e%2e/package.json blocked', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());

  const createRes = await httpJson(`${srv.baseUrl}/api/runs`, {
    method: 'POST',
    body: { goal: 'Preview traversal test', stepDelayMs: 15 },
  });
  const runId = createRes.json.run.id;

  await waitFor(async () => {
    const st = await httpJson(`${srv.baseUrl}/api/state`);
    const found = st.json?.runs?.find((r) => r.id === runId);
    return found?.status === 'ready' ? found : null;
  });
  await httpJson(`${srv.baseUrl}/api/runs/${runId}/launch`, { method: 'POST', body: {} });

  const travRes = await fetch(`${srv.baseUrl}/preview/${runId}/%2e%2e/%2e%2e/package.json`);
  assert.equal(travRes.status, 404);
  const body = await travRes.text();
  assert.equal(body.includes('"agent-orchestrator-os"'), false);
});

// ============================================================================
// F8: Runner CLI & Harness Boundaries (5 tests)
// ============================================================================

test('T2-F8-01: Invalid --tier argument exits non-zero with clear error', () => {
  const res = spawnSync(process.execPath, [RUNNER_PATH, '--tier', '99'], { encoding: 'utf8' });
  assert.notEqual(res.status, 0);
  assert.match(`${res.stderr} ${res.stdout}`, /1, 2, 3, 4/);
});

test('T2-F8-02: Unknown CLI flag exits non-zero', () => {
  const res = spawnSync(process.execPath, [RUNNER_PATH, '--bogus-flag'], { encoding: 'utf8' });
  assert.notEqual(res.status, 0);
  assert.match(`${res.stderr} ${res.stdout}`, /Unknown CLI flag/i);
});

test('T2-F8-03: Runner propagates non-zero exit code when a test fails', async () => {
  const dirs = createIsolatedDirs('shadow-runner-fail-');
  try {
    const failingTest = path.join(dirs.root, 'tier1-features.test.js');
    fs.writeFileSync(
      failingTest,
      `import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('synthetic fail', () => { assert.equal(1, 2); });\n`,
      'utf8'
    );
    const code = await runE2e(['--tier', '1'], {
      e2eDir: dirs.root,
      stdout: { write() {} },
      stderr: { write() {} },
    });
    assert.notEqual(code, 0, 'Runner must propagate non-zero exit code on test failure');
  } finally {
    dirs.cleanup();
  }
});

test('T2-F8-04: Chrome binary discovery fails gracefully with actionable error when CHROME_BIN invalid', () => {
  assert.throws(
    () => discoverBrowserBinary({ env: { CHROME_BIN: '/nonexistent/chrome' } }),
    (err) => /CHROME_BIN/.test(err.message) && /Standard searched paths/i.test(err.message)
  );
});

test('T2-F8-05: Server readiness timeout aborts cleanly without orphan process', async () => {
  const dirs = createIsolatedDirs('shadow-timeout-');
  const script = path.join(dirs.root, 'hang.mjs');
  fs.writeFileSync(script, 'setInterval(() => {}, 1000);\n', 'utf8');

  try {
    await assert.rejects(
      () => startShadowServer({ tempDirs: dirs, scriptPath: script, startupTimeoutMs: 300 }),
      /readiness timeout/i
    );
  } finally {
    dirs.cleanup();
  }
});
