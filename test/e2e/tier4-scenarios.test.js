import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  startShadowServer,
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
  closeActiveOverlay,
  findForbiddenLegacyTerms,
} from './helpers/hud-audit.js';

test('T4-01: Cold Start HUD Verification & Screenshot Capture (1440x900)', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());
  const browser = await launchBrowser({ width: 1440, height: 900 });
  t.after(() => browser.close());

  await browser.navigate(srv.baseUrl);
  await browser.waitForFunction('document.body.innerText.includes("SHADOW")', { timeoutMs: 7000 });
  await delay(300);

  const zones = await auditHudZones(browser);
  for (const [zoneName, info] of Object.entries(zones.zones)) {
    assert.equal(info.ok, true, `Zone ${zoneName} failed: ${JSON.stringify(info)}`);
  }

  const layout = await auditHudLayout(browser);
  assert.equal(layout.horizontalOverflow, false, `scrollWidth=${layout.scrollWidth}`);
  assert.deepEqual(layout.textCollisions, [], `Text collisions: ${JSON.stringify(layout.textCollisions)}`);
  assert.deepEqual(layout.svgCollisions, [], `SVG collisions: ${JSON.stringify(layout.svgCollisions)}`);
  assert.deepEqual(layout.clippedElements, [], `Clipped elements: ${JSON.stringify(layout.clippedElements)}`);

  const bodyText = await browser.evaluate('document.body.innerText');
  assert.deepEqual(findForbiddenLegacyTerms(bodyText), []);

  const outDir = process.env.SHADOW_E2E_SCREENSHOT_DIR || path.join(srv.dirs.root, 'artifacts');
  const shotPath = path.join(outDir, 'shadow-hud-1440x900.png');
  const png = await browser.screenshot({ path: shotPath });
  assert.ok(fs.existsSync(shotPath), 'Screenshot PNG file was not written');
  assert.ok(png.length > 5000, `Expected non-trivial HUD screenshot, got ${png.length} bytes`);
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  const errs = browser.getErrors();
  assert.deepEqual(errs.consoleErrors, []);
  assert.deepEqual(errs.pageErrors, []);
});

test('T4-02: Operator Dispatches Prompts to All 4 Bots from HUD', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());
  const browser = await launchBrowser({ width: 1440, height: 900 });
  t.after(() => browser.close());

  await browser.navigate(srv.baseUrl);
  await browser.waitForFunction('document.body.innerText.includes("SHADOW")', { timeoutMs: 7000 });

  for (const [id] of [
    ['claude'],
    ['muse'],
    ['gpt'],
    ['grok'],
    ['gemini'],
  ]) {
    const beforeBodyText = await browser.evaluate('document.body.innerText');
    const promptText = `T4_02_${id.toUpperCase()}_DIAGNOSTIC`;
    await dispatchHudPrompt(browser, { target: id, prompt: promptText });
    const bot = await waitFor(async () => {
      const st = await httpJson(`${srv.baseUrl}/api/state`);
      const found = st.json.bots.find((b) => b.id === id);
      return found.metrics.requestsTotal >= 1 ? found : null;
    }, 6000);
    const rawSnippet = String(bot.lastResponse || '').trim().slice(0, 24);
    const safeSnippet = rawSnippet.length >= 6 && !beforeBodyText.includes(rawSnippet) ? rawSnippet : '';
    await browser.waitForFunction(
      `(() => {
        const text = document.body.innerText;
        return text.includes(${JSON.stringify(promptText)}) || (${JSON.stringify(safeSnippet)}.length >= 6 && text.includes(${JSON.stringify(safeSnippet)}));
      })()`,
      { timeoutMs: 5000 }
    );
  }

  const finalState = await httpJson(`${srv.baseUrl}/api/state`);
  const totalReq = finalState.json.bots.reduce((sum, b) => sum + b.metrics.requestsTotal, 0);
  assert.ok(totalReq >= 5, `Expected >= 5 completed bot requests, got ${totalReq}`);

  const layout = await auditHudLayout(browser);
  assert.equal(layout.horizontalOverflow, false);
  assert.deepEqual(layout.textCollisions, []);
  assert.deepEqual(browser.getErrors().consoleErrors, []);
  assert.deepEqual(browser.getErrors().pageErrors, []);
});

test('T4-03: Operator Configures Masked API Key, Model & System Instructions via Inspector across Restart', async (t) => {
  let srv = await startShadowServer();
  t.after(() => srv?.stop());
  const browser = await launchBrowser({ width: 1440, height: 900 });
  t.after(() => browser.close());

  const secret = 'sk-e2e-real-key-7744';
  await browser.navigate(srv.baseUrl);
  await browser.waitForFunction('document.body.innerText.includes("Claude")', { timeoutMs: 7000 });

  await openBotInspector(browser, 'Claude');
  const ready = await browser.evaluate(`(() => {
    const overlays = Array.from(document.querySelectorAll('[role="dialog"], [aria-modal="true"], aside, dialog, .drawer, .inspector, .modal'))
      .filter((el) => getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().width > 120);
    const root = overlays[0] || document;
    const inputs = Array.from(root.querySelectorAll('input, textarea'));
    const modelInp = inputs.find((i) => /model/i.test((i.name || '') + ' ' + (i.id || '') + ' ' + (i.placeholder || '') + ' ' + (i.getAttribute('aria-label') || '')));
    const sysInp = inputs.find((i) => i.tagName.toLowerCase() === 'textarea' || /system|instruction/i.test((i.name || '') + ' ' + (i.id || '') + ' ' + (i.placeholder || '')));
    const keyInp = inputs.find((i) => i.type === 'password' || (i.type !== 'number' && /api[-_ ]?key|secret|auth[-_ ]?token/i.test((i.name || '') + ' ' + (i.id || '') + ' ' + (i.placeholder || '') + ' ' + (i.getAttribute('aria-label') || ''))));
    const saveBtn = Array.from(root.querySelectorAll('button')).find((b) => /save|apply|update/i.test(b.innerText || ''));
    if (!modelInp || !sysInp || !keyInp || !saveBtn) return false;
    modelInp.setAttribute('data-e2e-t4-model', '1');
    sysInp.setAttribute('data-e2e-t4-sys', '1');
    keyInp.setAttribute('data-e2e-t4-key', '1');
    saveBtn.setAttribute('data-e2e-t4-save', '1');
    return true;
  })()`);
  assert.equal(ready, true, 'Expected model, systemInstructions, apiKey, and Save button in Inspector');

  await browser.type('[data-e2e-t4-model="1"]', 'claude-shadow-t4', { clear: true });
  await browser.type('[data-e2e-t4-sys="1"]', 'T4 persisted instructions', { clear: true });
  await browser.type('[data-e2e-t4-key="1"]', secret, { clear: true });
  await browser.click('[data-e2e-t4-save="1"]');
  await waitFor(async () => {
    const st = await httpJson(`${srv.baseUrl}/api/state`);
    const claude = st.json?.bots?.find((b) => b.id === 'claude');
    return claude?.model === 'claude-shadow-t4' &&
      claude?.config?.systemInstructions === 'T4 persisted instructions' &&
      claude?.config?.hasApiKey === true
      ? claude
      : null;
  }, 6000);

  // Restart server and reload browser
  srv = await srv.restart();
  await browser.navigate(srv.baseUrl);
  await browser.waitForFunction('document.body.innerText.includes("Claude")', { timeoutMs: 7000 });
  await openBotInspector(browser, 'Claude');

  const stateRes = await httpJson(`${srv.baseUrl}/api/state`);
  assert.equal(stateRes.text.includes(secret), false, 'Raw key must never appear in /api/state');
  const claude = stateRes.json.bots.find((b) => b.id === 'claude');
  assert.equal(claude.model, 'claude-shadow-t4');
  assert.equal(claude.config.systemInstructions, 'T4 persisted instructions');
  assert.equal(claude.config.hasApiKey, true);
  assert.ok(claude.config.maskedKey.endsWith('7744'));

  const domContent = await browser.evaluate(`(() => {
    const vals = Array.from(document.querySelectorAll('input, textarea')).map((el) => el.value || '').join(' ');
    return document.body.innerText + ' ' + vals;
  })()`);
  assert.match(domContent, /claude-shadow-t4/);
  assert.match(domContent, /T4 persisted instructions/);
  assert.match(domContent, /7744/);
  assert.equal(domContent.includes(secret), false, 'Raw key must never appear in DOM');
});

test('T4-04: Rate-Limit 429 Recovery Workflow in Live HUD', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());
  const browser = await launchBrowser({ width: 1440, height: 900 });
  t.after(() => browser.close());

  await browser.navigate(srv.baseUrl);
  await browser.waitForFunction('document.body.innerText.includes("Grok")', { timeoutMs: 7000 });

  await httpJson(`${srv.baseUrl}/api/bots/grok/action`, {
    method: 'POST',
    body: { action: 'simulate-limit', resetAfterMs: 15000 },
  });

  await browser.waitForFunction(
    '/rate|limit|429|cooldown|wait/i.test(document.body.innerText)',
    { timeoutMs: 5000 }
  );

  const blocked = await httpJson(`${srv.baseUrl}/api/bots/grok/prompt`, {
    method: 'POST',
    body: { prompt: 'Should fail during limit' },
  });
  assert.equal(blocked.status, 429);

  await httpJson(`${srv.baseUrl}/api/bots/grok/action`, {
    method: 'POST',
    body: { action: 'resume' },
  });

  await dispatchHudPrompt(browser, { target: 'grok', prompt: 'T4_04_RECOVERED_PROMPT' });
  await waitFor(async () => {
    const st = await httpJson(`${srv.baseUrl}/api/state`);
    const grok = st.json.bots.find((b) => b.id === 'grok');
    return grok.status !== 'rate_limited' && grok.metrics.requestsTotal >= 1 ? grok : null;
  }, 6000);

  assert.deepEqual(browser.getErrors().pageErrors, []);
});

test('T4-05: Full 4-Bot Broadcast + Orchestrated Build Run + Preview Launch', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());
  const sse = await connectSse(`${srv.baseUrl}/api/events`);
  t.after(() => sse.close());
  const browser = await launchBrowser({ width: 1440, height: 900 });
  t.after(() => browser.close());

  await sse.waitForEvent((e) => e.event === 'state', 4000);
  await browser.navigate(srv.baseUrl);
  await browser.waitForFunction('document.body.innerText.includes("SHADOW")', { timeoutMs: 7000 });

  await dispatchHudPrompt(browser, { target: 'all', prompt: 'Mesh readiness check' });
  await waitFor(async () => {
    const st = await httpJson(`${srv.baseUrl}/api/state`);
    return st.json.bots.every((b) => b.metrics.requestsTotal >= 1) ? st.json : null;
  }, 7000);

  const runRes = await httpJson(`${srv.baseUrl}/api/runs`, {
    method: 'POST',
    body: { goal: 'Build SHADOW telemetry app', stepDelayMs: 20 },
  });
  assert.equal(runRes.status, 201);
  const runId = runRes.json.run.id;

  await sse.waitForEvent(
    (e) =>
      e.event === 'state' &&
      Array.isArray(e.data?.runs) &&
      e.data.runs.some((r) => r.id === runId && r.status === 'ready'),
    8000
  );

  const launchRes = await httpJson(`${srv.baseUrl}/api/runs/${runId}/launch`, {
    method: 'POST',
    body: {},
  });
  assert.equal(launchRes.status, 200);

  await browser.navigate(`${srv.baseUrl}/preview/${runId}/`);
  const previewText = await browser.evaluate('document.body.innerText');
  assert.match(previewText, /SHADOW/i);
  assert.match(previewText, /Build SHADOW telemetry app/);
  assert.deepEqual(findForbiddenLegacyTerms(previewText), []);
  assert.deepEqual(browser.getErrors().consoleErrors, []);
  assert.deepEqual(browser.getErrors().pageErrors, []);
});

test('T4-06: Multi-Viewport Layout Audit (1280x800 & 1440x900) + Repo Workspace Workflow', async (t) => {
  const srv = await startShadowServer();
  t.after(() => srv.stop());
  const repo = await createTempGitRepo({
    name: 't4-workspace-repo',
    files: {
      'package.json': JSON.stringify({ name: 't4-workspace-repo' }),
      'README.md': '# T4 Workspace Repo\n',
    },
  });
  t.after(() => repo.cleanup());
  const browser = await launchBrowser({ width: 1440, height: 900 });
  t.after(() => browser.close());

  await browser.navigate(srv.baseUrl);
  await browser.waitForFunction('document.body.innerText.includes("SHADOW")', { timeoutMs: 7000 });

  await openRepoModal(browser);
  const prep = await browser.evaluate(`(() => {
    const inputs = Array.from(document.querySelectorAll('input, textarea')).filter((el) => {
      const st = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      if (st.display === 'none' || st.visibility === 'hidden' || r.width < 80) return false;
      const hint = (el.placeholder || '') + ' ' + (el.getAttribute('aria-label') || '') + ' ' + (el.name || '') + ' ' + (el.id || '');
      return /repo|github|owner|url|clone/i.test(hint);
    });
    if (!inputs[0]) return false;
    inputs[0].setAttribute('data-e2e-repo-url', '1');
    const container = inputs[0].closest('form, [role="dialog"], aside, dialog, .modal') || document;
    const cloneBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      /clone|add|import|submit/i.test(b.innerText || '')
    );
    if (!cloneBtn) return false;
    cloneBtn.setAttribute('data-e2e-repo-submit', '1');
    return true;
  })()`);
  assert.equal(prep, true, 'Expected repo URL input and Clone button in Repo modal');

  await browser.type('[data-e2e-repo-url="1"]', repo.fileUrl, { clear: true });
  await browser.click('[data-e2e-repo-submit="1"]');

  await waitFor(async () => {
    const st = await httpJson(`${srv.baseUrl}/api/state`);
    return st.json.repos.length >= 1 ? st.json.repos[0] : null;
  }, 8000);

  await closeActiveOverlay(browser);

  for (const [w, h] of [
    [1440, 900],
    [1280, 800],
  ]) {
    await browser.setViewport(w, h);
    await delay(180);
    const zones = await auditHudZones(browser);
    for (const [zoneName, info] of Object.entries(zones.zones)) {
      assert.equal(info.ok, true, `${w}x${h} zone ${zoneName} failed: ${JSON.stringify(info)}`);
    }
    const layout = await auditHudLayout(browser);
    assert.equal(layout.horizontalOverflow, false, `Overflow at ${w}x${h}`);
    assert.deepEqual(layout.textCollisions, [], `Text collisions at ${w}x${h}`);
    assert.deepEqual(layout.svgCollisions, [], `SVG collisions at ${w}x${h}`);
  }

  assert.deepEqual(browser.getErrors().consoleErrors, []);
  assert.deepEqual(browser.getErrors().pageErrors, []);
});
