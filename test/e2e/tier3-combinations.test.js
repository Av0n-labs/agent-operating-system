import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  createIsolatedDirs,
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
  auditHudLayout,
  dispatchHudPrompt,
  openBotInspector,
  findForbiddenLegacyTerms,
} from './helpers/hud-audit.js';

test('T3-01: F4 Prompt -> F4 SSE -> F6 HUD Sync without page reload', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());
  const sse = await connectSse(`${srv.baseUrl}/api/events`);
  t.after(() => sse.close());
  const browser = await launchBrowser({ width: 1440, height: 900 });
  t.after(() => browser.close());

  await sse.waitForEvent((e) => e.event === 'state', 4000);
  await browser.navigate(srv.baseUrl);
  await browser.waitForFunction('document.body.innerText.includes("Claude")', { timeoutMs: 6000 });
  const beforeBodyText = await browser.evaluate('document.body.innerText');

  const sseBefore = sse.events.length;
  const promptText = 'T3_01_SSE_SYNC_CHECK';
  const promptRes = await httpJson(`${srv.baseUrl}/api/bots/claude/prompt`, {
    method: 'POST',
    body: { prompt: promptText },
  });
  assert.equal(promptRes.status, 200);

  const sseEvt = await sse.waitForEvent(
    (e) => sse.events.indexOf(e) >= sseBefore && (e.event === 'bot_event' || e.event === 'state'),
    4000
  );
  assert.ok(sseEvt);

  const rawSnippet = String(promptRes.json?.result?.output || '').trim().slice(0, 24);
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

test('T3-02: F2 Masked Config -> F3 Live-API Mock Upstream -> F2 Persistence across restart', async (t) => {
  const mock = await createMockUpstreamServer();
  t.after(() => mock.close());
  let srv = await startShadowServer();
  t.after(() => srv?.stop());

  const secret = 'sk-live-combo-5566';
  const cfgRes = await httpJson(`${srv.baseUrl}/api/bots/gpt/config`, {
    method: 'PATCH',
    body: {
      apiKey: secret,
      endpoint: mock.urls.gpt,
      executionMode: 'live-api',
    },
  });
  assert.equal(cfgRes.status, 200);

  srv = await srv.restart();

  const sse = await connectSse(`${srv.baseUrl}/api/events`);
  t.after(() => sse.close());
  const stateEvt = await sse.waitForEvent((e) => e.event === 'state', 4000);
  assert.equal(stateEvt.rawData.includes(secret), false, 'Raw secret leaked in SSE after restart');

  const promptRes = await httpJson(`${srv.baseUrl}/api/bots/gpt/prompt`, {
    method: 'POST',
    body: { prompt: 'Verify persisted secret in live-api' },
  });
  assert.equal(promptRes.status, 200, promptRes.text);

  const reqs = mock.getRequests();
  assert.ok(reqs.length >= 1);
  assert.match(reqs[0].headers.authorization || '', new RegExp(secret));

  const stateRes = await httpJson(`${srv.baseUrl}/api/state`);
  assert.equal(stateRes.text.includes(secret), false);
  const gpt = stateRes.json.bots.find((b) => b.id === 'gpt');
  assert.equal(gpt.config.hasApiKey, true);
  assert.ok(gpt.config.maskedKey.endsWith('5566'));
});

test('T3-03: F3 simulate-limit -> F4 SSE tick + 429 Guard -> F3 resume -> F4 Prompt', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());
  const sse = await connectSse(`${srv.baseUrl}/api/events`);
  t.after(() => sse.close());

  await sse.waitForEvent((e) => e.event === 'state', 4000);

  const simRes = await httpJson(`${srv.baseUrl}/api/bots/muse/action`, {
    method: 'POST',
    body: { action: 'simulate-limit', resetAfterMs: 6000 },
  });
  assert.equal(simRes.status, 200);
  assert.equal(simRes.json.bot.status, 'rate_limited');

  const tickOrState = await sse.waitForEvent(
    (e) => e.event === 'tick' || (e.event === 'state' && JSON.stringify(e.data).includes('rate_limited')),
    4000
  );
  assert.ok(tickOrState);

  const blockedRes = await httpJson(`${srv.baseUrl}/api/bots/muse/prompt`, {
    method: 'POST',
    body: { prompt: 'Blocked during limit' },
  });
  assert.equal(blockedRes.status, 429);

  const resumeRes = await httpJson(`${srv.baseUrl}/api/bots/muse/action`, {
    method: 'POST',
    body: { action: 'resume' },
  });
  assert.equal(resumeRes.status, 200);

  const okRes = await httpJson(`${srv.baseUrl}/api/bots/muse/prompt`, {
    method: 'POST',
    body: { prompt: 'Recovered after resume' },
  });
  assert.equal(okRes.status, 200);
  assert.ok(okRes.json.bot.metrics.requestsTotal >= 1);
});

test('T3-04: F4 Broadcast (4 Bots) -> F6 HUD 4-Card & Queue Update', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());
  const browser = await launchBrowser({ width: 1440, height: 900 });
  t.after(() => browser.close());

  await browser.navigate(srv.baseUrl);
  await browser.waitForFunction('document.body.innerText.includes("SHADOW")', { timeoutMs: 6000 });
  const beforeBodyText = await browser.evaluate('document.body.innerText');

  const promptText = 'T3_04_SYNC_ALL_NODES';
  const bRes = await httpJson(`${srv.baseUrl}/api/bots/broadcast`, {
    method: 'POST',
    body: { prompt: promptText },
  });
  assert.equal(bRes.status, 200);

  const freshSnippets = ['claude', 'muse', 'gpt', 'grok', 'gemini']
    .map((id) => String(bRes.json?.results?.[id]?.output || '').trim().slice(0, 24))
    .filter((s) => s.length >= 6 && !beforeBodyText.includes(s));

  await browser.waitForFunction(
    `(() => {
      const text = document.body.innerText;
      const snippets = ${JSON.stringify(freshSnippets)};
      return text.includes(${JSON.stringify(promptText)}) || (snippets.length === 5 && snippets.every((s) => text.includes(s)));
    })()`,
    { timeoutMs: 5000 }
  );

  const stateRes = await httpJson(`${srv.baseUrl}/api/state`);
  assert.ok(stateRes.json.bots.every((b) => b.metrics.requestsTotal >= 1));
  assert.deepEqual(browser.getErrors().pageErrors, []);
});

test('T3-05: F7 Repo Clone (file://) + Multi-Step Run -> F1 Preview Branding in Chromium', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());
  const repo = await createTempGitRepo({
    name: 'combo-repo',
    files: {
      'package.json': JSON.stringify({ name: 'combo-repo' }),
      'CLAUDE.md': '# Combo Repo Rules\n',
    },
  });
  t.after(() => repo.cleanup());
  const browser = await launchBrowser({ width: 1280, height: 800 });
  t.after(() => browser.close());

  const cloneRes = await httpJson(`${srv.baseUrl}/api/repos/clone`, {
    method: 'POST',
    body: { repoUrl: repo.fileUrl },
  });
  assert.equal(cloneRes.status, 201);
  const repoId = cloneRes.json.repo.id;

  const runRes = await httpJson(`${srv.baseUrl}/api/runs`, {
    method: 'POST',
    body: { goal: 'Integrate combo repo', targetRepoIds: [repoId], stepDelayMs: 15 },
  });
  assert.equal(runRes.status, 201);
  const runId = runRes.json.run.id;

  await waitFor(async () => {
    const st = await httpJson(`${srv.baseUrl}/api/state`);
    const found = st.json?.runs?.find((r) => r.id === runId);
    return found?.status === 'ready' ? found : null;
  });

  await httpJson(`${srv.baseUrl}/api/runs/${runId}/launch`, { method: 'POST', body: {} });
  await browser.navigate(`${srv.baseUrl}/preview/${runId}/`);

  const text = await browser.evaluate('document.body.innerText');
  assert.match(text, /SHADOW/i);
  assert.match(text, /Integrate combo repo/);
  assert.deepEqual(findForbiddenLegacyTerms(text), []);
  assert.deepEqual(browser.getErrors().pageErrors, []);
});

test('T3-06: F6 Interactive HUD Command Dispatch -> F4 API -> F5 Layout Integrity', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());
  const browser = await launchBrowser({ width: 1440, height: 900 });
  t.after(() => browser.close());

  await browser.navigate(srv.baseUrl);
  await browser.waitForFunction('document.body.innerText.includes("Grok")', { timeoutMs: 6000 });

  await dispatchHudPrompt(browser, { target: 'grok', prompt: 'Analyze mesh latency' });

  await waitFor(async () => {
    const st = await httpJson(`${srv.baseUrl}/api/state`);
    const grok = st.json.bots.find((b) => b.id === 'grok');
    return grok.metrics.requestsTotal >= 1 ? grok : null;
  }, 6000);

  await delay(250);
  const layout = await auditHudLayout(browser);
  assert.equal(layout.horizontalOverflow, false);
  assert.deepEqual(layout.textCollisions, []);
  assert.deepEqual(browser.getErrors().consoleErrors, []);
  assert.deepEqual(browser.getErrors().pageErrors, []);
});

test('T3-07: F6 Inspector Drawer Config Edit -> F2 Disk Persistence -> Page Reload Sync', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());
  const browser = await launchBrowser({ width: 1440, height: 900 });
  t.after(() => browser.close());

  const secret = 'sk-drawer-8899';
  await browser.navigate(srv.baseUrl);
  await browser.waitForFunction('document.body.innerText.includes("Claude")', { timeoutMs: 6000 });

  await openBotInspector(browser, 'Claude');

  const prepared = await browser.evaluate(`(() => {
    const overlays = Array.from(document.querySelectorAll('[role="dialog"], [aria-modal="true"], aside, dialog, .drawer, .inspector, .modal'))
      .filter((el) => getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().width > 120);
    const root = overlays[0] || document;
    const inputs = Array.from(root.querySelectorAll('input, textarea'));
    const modelInp = inputs.find((i) => /model/i.test((i.name || '') + ' ' + (i.id || '') + ' ' + (i.placeholder || '') + ' ' + (i.getAttribute('aria-label') || '')));
    const sysInp = inputs.find((i) => i.tagName.toLowerCase() === 'textarea' || /system|instruction/i.test((i.name || '') + ' ' + (i.id || '') + ' ' + (i.placeholder || '')));
    const keyInp = inputs.find((i) => i.type === 'password' || (i.type !== 'number' && /api[-_ ]?key|secret|auth[-_ ]?token/i.test((i.name || '') + ' ' + (i.id || '') + ' ' + (i.placeholder || '') + ' ' + (i.getAttribute('aria-label') || ''))));
    const saveBtn = Array.from(root.querySelectorAll('button')).find((b) => /save|apply|update/i.test(b.innerText || ''));
    if (!modelInp || !sysInp || !keyInp || !saveBtn) return false;
    modelInp.setAttribute('data-e2e-model', '1');
    sysInp.setAttribute('data-e2e-sys', '1');
    keyInp.setAttribute('data-e2e-key', '1');
    saveBtn.setAttribute('data-e2e-save', '1');
    return true;
  })()`);
  assert.equal(prepared, true, 'Inspector Drawer must expose model, systemInstructions, apiKey, and Save button');

  await browser.type('[data-e2e-model="1"]', 'claude-shadow-persisted', { clear: true });
  await browser.type('[data-e2e-sys="1"]', 'Persisted drawer instructions', { clear: true });
  await browser.type('[data-e2e-key="1"]', secret, { clear: true });
  await browser.click('[data-e2e-save="1"]');
  await waitFor(async () => {
    const st = await httpJson(`${srv.baseUrl}/api/state`);
    const claude = st.json?.bots?.find((b) => b.id === 'claude');
    return claude?.model === 'claude-shadow-persisted' &&
      claude?.config?.systemInstructions === 'Persisted drawer instructions' &&
      claude?.config?.hasApiKey === true
      ? claude
      : null;
  }, 6000);

  await browser.navigate(srv.baseUrl);
  await browser.waitForFunction('document.body.innerText.includes("Claude")', { timeoutMs: 6000 });
  await openBotInspector(browser, 'Claude');

  const inspectorText = await browser.evaluate(`(() => {
    const vals = Array.from(document.querySelectorAll('input, textarea')).map((el) => el.value || '').join(' ');
    return document.body.innerText + ' ' + vals;
  })()`);
  assert.match(inspectorText, /claude-shadow-persisted/);
  assert.match(inspectorText, /Persisted drawer instructions/);
  assert.match(inspectorText, /8899/);
  assert.equal(inspectorText.includes(secret), false, 'Raw secret must not appear after reload');
});

test('T3-08: F2 Legacy State Migration -> F4 Compatibility Alias -> F1 Branding', async (t) => {
  const dirs = createIsolatedDirs('shadow-legacy-mig-');
  t.after(() => dirs.cleanup());
  const legacyState = {
    version: 1,
    updatedAt: new Date().toISOString(),
    agents: [
      { id: 'antigravity', name: 'Antigravity', role: 'Architect', status: 'idle', systemInstructions: 'Legacy 1' },
      { id: 'claude-code', name: 'Claude Code', role: 'Engineer', status: 'idle', systemInstructions: 'Legacy 2' },
      { id: 'codex', name: 'Codex', role: 'QA', status: 'idle', systemInstructions: 'Legacy 3' },
      { id: 'ollama', name: 'Ollama', role: 'Mediator', status: 'idle', systemInstructions: 'Legacy 4' },
    ],
    runs: [],
    repos: [],
  };
  fs.writeFileSync(path.join(dirs.dataDir, 'orchestrator-state.json'), JSON.stringify(legacyState, null, 2), 'utf8');

  const srv = await startShadowServer({ tempDirs: dirs });
  t.after(() => srv.stop());

  const stateRes = await httpJson(`${srv.baseUrl}/api/state`);
  assert.equal(stateRes.status, 200);
  assert.equal(stateRes.json?.system?.osName, 'SHADOW OS');
  assert.deepEqual(
    stateRes.json.bots.map((b) => b.id),
    ['claude', 'muse', 'gpt', 'grok', 'gemini']
  );

  const compatRes = await httpJson(`${srv.baseUrl}/api/agents/claude/test`, {
    method: 'POST',
    body: { prompt: 'Legacy compatibility ping' },
  });
  assert.equal(compatRes.status, 200);
});

test('T3-09: F4/F6 MCP, Skill & Plugin Mutations -> SSE -> Inspector Drawer', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());
  const browser = await launchBrowser({ width: 1440, height: 900 });
  t.after(() => browser.close());

  await browser.navigate(srv.baseUrl);
  await browser.waitForFunction('document.body.innerText.includes("GPT")', { timeoutMs: 6000 });

  const mcpRes = await httpJson(`${srv.baseUrl}/api/agents/gpt/mcp`, {
    method: 'POST',
    body: { name: 'Shadow-SQLite-MCP', transport: 'stdio', endpoint: 'npx mcp-sqlite', tools: 'query' },
  });
  assert.equal(mcpRes.status, 201);

  const skillRes = await httpJson(`${srv.baseUrl}/api/agents/gpt/skills`, {
    method: 'POST',
    body: { name: 'shadow-concise-skill', description: 'Concise output', content: 'Be brief.' },
  });
  assert.equal(skillRes.status, 201);

  const st = await httpJson(`${srv.baseUrl}/api/state`);
  const gpt = st.json.bots.find((b) => b.id === 'gpt');
  if (gpt.plugins.length > 0) {
    const plugRes = await httpJson(
      `${srv.baseUrl}/api/agents/gpt/plugins/${encodeURIComponent(gpt.plugins[0].id)}/toggle`,
      { method: 'POST', body: {} }
    );
    assert.equal(plugRes.status, 200);
  }

  await openBotInspector(browser, 'GPT');
  await browser.waitForFunction(
    `document.body.innerText.includes("Shadow-SQLite-MCP") && document.body.innerText.includes("shadow-concise-skill")`,
    { timeoutMs: 5000 }
  );
});

test('T3-10: F7 Run simulate-limit -> Server Restart Checkpoint Recovery -> F7 Launch Preview', async (t) => {
  let srv = await startShadowServer();
  t.after(() => srv?.stop());

  const runRes = await httpJson(`${srv.baseUrl}/api/runs`, {
    method: 'POST',
    body: { goal: 'Checkpoint restart recovery', stepDelayMs: 30, simulateLimitOnStep: 2 },
  });
  assert.equal(runRes.status, 201);
  const runId = runRes.json.run.id;

  await waitFor(async () => {
    const st = await httpJson(`${srv.baseUrl}/api/state`);
    const found = st.json?.runs?.find((r) => r.id === runId);
    return found?.status === 'waiting_for_limit' ? found : null;
  }, 6000);

  // Shorten cooldown on disk if needed? No, test default/auto recovery by restarting cleanly and waiting
  srv = await srv.restart();

  const readyRun = await waitFor(async () => {
    const st = await httpJson(`${srv.baseUrl}/api/state`);
    const found = st.json?.runs?.find((r) => r.id === runId);
    return found?.status === 'ready' ? found : null;
  }, 25000);

  assert.equal(readyRun.steps.length, 5);
  assert.ok(readyRun.steps.every((s) => s.status === 'completed'));

  const launchRes = await httpJson(`${srv.baseUrl}/api/runs/${runId}/launch`, {
    method: 'POST',
    body: {},
  });
  assert.equal(launchRes.status, 200);

  const previewRes = await fetch(`${srv.baseUrl}/preview/${runId}/`);
  assert.equal(previewRes.status, 200);
  const html = await previewRes.text();
  assert.match(html, /SHADOW/i);
  assert.match(html, /Checkpoint restart recovery/);
});
