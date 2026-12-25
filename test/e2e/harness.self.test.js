import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

import {
  parseCliArgs,
  resolveTargetFiles,
  collectJsFiles,
  runSyntaxChecks,
} from './run-e2e.js';
import {
  allocateFreePort,
  createIsolatedDirs,
  startShadowServer,
  createMockUpstreamServer,
  parseSseBuffer,
  connectSse,
  createTempGitRepo,
} from './helpers/server-harness.js';
import { discoverBrowserBinary, launchBrowser } from './helpers/browser-harness.js';
import {
  auditHudZones,
  auditHudLayout,
  dispatchHudPrompt,
  openBotInspector,
} from './helpers/hud-audit.js';

const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const RUNNER_PATH = path.resolve(__dirname, 'run-e2e.js');

test('Self-Test 1: CLI argument parsing, dry-run validation, and invalid flag exit codes', async () => {
  assert.deepEqual(parseCliArgs([]), {
    tier: null,
    selfTest: false,
    dryRun: false,
    help: false,
    error: null,
  });
  assert.equal(parseCliArgs(['--tier', '2']).tier, '2');
  assert.equal(parseCliArgs(['--tier=4']).tier, '4');
  assert.equal(parseCliArgs(['--tier', 'all']).tier, 'all');
  assert.equal(parseCliArgs(['--self-test', '--dry-run']).selfTest, true);
  assert.equal(parseCliArgs(['--self-test', '--dry-run']).dryRun, true);
  assert.ok(parseCliArgs(['--tier', '99']).error);
  assert.ok(parseCliArgs(['--tier']).error);
  assert.ok(parseCliArgs(['--bogus-flag']).error);

  const resolvedT2 = resolveTargetFiles({ tier: '2', selfTest: false }, __dirname);
  assert.equal(resolvedT2.allTargets.length, 1);
  assert.ok(resolvedT2.allTargets[0].endsWith('tier2-boundaries.test.js'));

  const resolvedSelf = resolveTargetFiles({ selfTest: true }, __dirname);
  assert.equal(resolvedSelf.files.length, 1);
  assert.ok(resolvedSelf.files[0].endsWith('harness.self.test.js'));

  const drySelf = spawnSync(process.execPath, [RUNNER_PATH, '--dry-run', '--self-test'], {
    encoding: 'utf8',
  });
  assert.equal(drySelf.status, 0, drySelf.stderr);
  assert.match(drySelf.stdout, /harness\.self\.test\.js/);

  const badTier = spawnSync(process.execPath, [RUNNER_PATH, '--tier', '99'], {
    encoding: 'utf8',
  });
  assert.notEqual(badTier.status, 0);
  assert.match(badTier.stderr, /1, 2, 3, 4/);

  const badFlag = spawnSync(process.execPath, [RUNNER_PATH, '--bogus-flag'], {
    encoding: 'utf8',
  });
  assert.notEqual(badFlag.status, 0);
  assert.match(badFlag.stderr, /Unknown CLI flag/);
});

test('Self-Test 2: Browser binary discovery and explicit CHROME_BIN error handling', async () => {
  assert.throws(
    () => discoverBrowserBinary({ env: { CHROME_BIN: '/nonexistent/shadow/chrome-bin' } }),
    /CHROME_BIN/
  );

  const discovered = discoverBrowserBinary();
  assert.ok(discovered, 'Expected Chrome/Chromium binary to be discovered on host');
  assert.ok(fs.existsSync(discovered.bin), `Binary does not exist: ${discovered.bin}`);

  const validOverride = discoverBrowserBinary({ env: { CHROME_BIN: discovered.bin } });
  assert.equal(validOverride.bin, discovered.bin);

  const ver = await execFileAsync(discovered.bin, ['--version']);
  assert.match(`${ver.stdout} ${ver.stderr}`, /chrom/i);
});

test('Self-Test 3: Headless Chromium CDP pipe smoke test, viewport, evaluation, screenshot & clean teardown', async () => {
  const browser = await launchBrowser({ transport: 'pipe', width: 1280, height: 800 });
  const profileDir = browser.userDataDir;

  try {
    const version = await browser.sendBrowser('Browser.getVersion');
    assert.ok(version.product, 'Expected Browser.getVersion product string');

    await browser.setViewport(1280, 800);
    await browser.navigate('data:text/html,<!doctype html><html><body><h1>SHADOW_CDP_OK</h1></body></html>');

    const text = await browser.evaluate('document.querySelector("h1").textContent');
    assert.equal(text, 'SHADOW_CDP_OK');

    const box = await browser.getBoundingBox('h1');
    assert.ok(box && box.visible && box.width > 0 && box.height > 0);

    const png = await browser.screenshot();
    assert.ok(Buffer.isBuffer(png));
    assert.ok(png.length > 500, `Expected non-trivial PNG screenshot, got ${png.length} bytes`);
    assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

    const errors = browser.getErrors();
    assert.equal(errors.consoleErrors.length, 0);
    assert.equal(errors.pageErrors.length, 0);
  } finally {
    await browser.close();
  }

  assert.equal(fs.existsSync(profileDir), false, 'Expected temp userDataDir to be cleaned after close()');
});

test('Self-Test 4: Mock HTTP upstream handles 200 across all 4 protocols and queued 429->200 recovery', async () => {
  const mock = await createMockUpstreamServer();
  try {
    const rClaude = await fetch(mock.urls.claude, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': 'sk-ant-mock' },
      body: JSON.stringify({ model: 'claude-3-7-sonnet', messages: [{ role: 'user', content: 'hi claude' }] }),
    });
    assert.equal(rClaude.status, 200);
    const claudeJson = await rClaude.json();
    assert.match(claudeJson.content[0].text, /hi claude/);

    const rGpt = await fetch(mock.urls.gpt, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer sk-openai-mock' },
      body: JSON.stringify({ model: 'gpt-4o', messages: [{ role: 'user', content: 'hi gpt' }] }),
    });
    assert.equal(rGpt.status, 200);
    const gptJson = await rGpt.json();
    assert.match(gptJson.choices[0].message.content, /hi gpt/);

    const rMuse = await fetch(mock.urls.muse, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'muse-local', messages: [{ role: 'user', content: 'hi muse' }] }),
    });
    assert.equal(rMuse.status, 200);
    const museJson = await rMuse.json();
    assert.match(museJson.message.content, /hi muse/);

    mock.queueResponse('/xai/v1/chat/completions', {
      status: 429,
      headers: { 'Retry-After': '1' },
      body: { error: { message: 'Queued rate limit' } },
    });

    const rGrok429 = await fetch(mock.urls.grok, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer xai-mock' },
      body: JSON.stringify({ model: 'grok-2', messages: [{ role: 'user', content: 'retry me' }] }),
    });
    assert.equal(rGrok429.status, 429);
    assert.equal(rGrok429.headers.get('retry-after'), '1');

    const rGrok200 = await fetch(mock.urls.grok, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer xai-mock' },
      body: JSON.stringify({ model: 'grok-2', messages: [{ role: 'user', content: 'retry me' }] }),
    });
    assert.equal(rGrok200.status, 200);

    const recorded = mock.getRequests();
    assert.equal(recorded.length, 5);
    assert.equal(recorded[0].headers['x-api-key'], 'sk-ant-mock');
    assert.equal(recorded[1].headers.authorization, 'Bearer sk-openai-mock');
  } finally {
    await mock.close();
  }
});

test('Self-Test 5: SSE buffer parser edge cases and live SSE stream helper', async () => {
  const parsed = parseSseBuffer(
    ': keepalive comment\nretry: 2000\n\nevent: state\ndata: {"ok":true}\n\nevent: multi\ndata: line1\ndata: line2\n\nevent: partial\ndata: {"unfinished":'
  );
  assert.equal(parsed.events.length, 2);
  assert.equal(parsed.events[0].event, 'state');
  assert.deepEqual(parsed.events[0].data, { ok: true });
  assert.equal(parsed.events[1].event, 'multi');
  assert.equal(parsed.events[1].data, 'line1\nline2');
  assert.match(parsed.remainder, /^event: partial/);

  const sseServer = http.createServer((req, res) => {
    if (req.url === '/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
      });
      res.write('event: state\ndata: {"boot":1}\n\n');
      setTimeout(() => {
        if (!res.writableEnded) {
          res.write('event: bot_event\ndata: {"botId":"claude"}\n\n');
        }
      }, 40);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => sseServer.listen(0, '127.0.0.1', resolve));
  const { port } = sseServer.address();
  let sse = null;

  try {
    sse = await connectSse(`http://127.0.0.1:${port}/events`);
    assert.match(sse.contentType, /text\/event-stream/);
    const stateEvt = await sse.waitForEvent((e) => e.event === 'state', 2000);
    assert.deepEqual(stateEvt.data, { boot: 1 });
    const botEvt = await sse.waitForEvent((e) => e.event === 'bot_event', 2000);
    assert.deepEqual(botEvt.data, { botId: 'claude' });
  } finally {
    if (sse) await sse.close();
    await new Promise((resolve) => sseServer.close(resolve));
  }
});

test('Self-Test 6: Temp git repository creation, clone, commitFile, pull, and cleanup', async (t) => {
  const dirs = createIsolatedDirs('shadow-self-git-');
  t.after(() => dirs.cleanup());
  const repo = await createTempGitRepo({
    name: 'self-repo',
    files: { 'README.md': '# Shadow Self Repo\n' },
  });
  t.after(() => repo.cleanup());

  const dest = path.join(dirs.reposDir, 'cloned');
  await execFileAsync('git', ['clone', repo.fileUrl, dest]);
  assert.ok(fs.existsSync(path.join(dest, 'README.md')));

  await repo.commitFile('docs/NOTE.md', 'Updated note\n', 'Add note');
  await execFileAsync('git', ['-C', dest, 'pull', '--ff-only']);
  assert.equal(fs.readFileSync(path.join(dest, 'docs', 'NOTE.md'), 'utf8'), 'Updated note\n');
});

test('Self-Test 7: Port allocator, isolated temp dirs, syntax check, and startup timeout cleanup', async (t) => {
  const port = await allocateFreePort();
  assert.ok(Number.isInteger(port) && port > 0 && port < 65536);

  const dirs = createIsolatedDirs('shadow-self-dirs-');
  t.after(() => dirs.cleanup());
  assert.ok(fs.existsSync(dirs.dataDir));
  assert.ok(fs.existsSync(dirs.reposDir));
  assert.ok(fs.existsSync(dirs.appsDir));

  // Verify timeout aborts cleanly without leaving dummy script or temp dirs around
  const dummyScript = path.join(dirs.root, 'never-listen.mjs');
  fs.writeFileSync(dummyScript, 'setInterval(() => {}, 1000);\n', 'utf8');

  await assert.rejects(
    () =>
      startShadowServer({
        tempDirs: dirs,
        scriptPath: dummyScript,
        startupTimeoutMs: 350,
      }),
    /readiness timeout/i
  );

  dirs.cleanup();
  assert.equal(fs.existsSync(dirs.root), false);

  const syntax = runSyntaxChecks(__dirname);
  assert.ok(syntax.checkedCount >= 4);
  assert.deepEqual(syntax.failures, []);
  assert.ok(collectJsFiles(__dirname).some((f) => f.endsWith('server-harness.js')));
});

test('Self-Test 8: Missing options.bin in pipe and ws modes rejects cleanly and removes shadow-cdp-* dirs', async () => {
  const tmpBase = process.env.SHADOW_E2E_TMPDIR || os.tmpdir();
  const listShadowCdpDirs = () =>
    new Set(fs.readdirSync(tmpBase).filter((name) => name.startsWith('shadow-cdp-')));

  const beforePipe = listShadowCdpDirs();
  await assert.rejects(
    () => launchBrowser({ bin: '/nonexistent/shadow-chrome', transport: 'pipe', timeoutMs: 2000 }),
    (err) => err && (err.code === 'ENOENT' || /ENOENT/i.test(err.message))
  );
  const afterPipe = listShadowCdpDirs();
  const leakedPipe = [...afterPipe].filter((d) => !beforePipe.has(d));
  assert.deepEqual(leakedPipe, [], `Leaked shadow-cdp-* dirs after pipe ENOENT: ${leakedPipe.join(', ')}`);

  const beforeWs = listShadowCdpDirs();
  await assert.rejects(
    () => launchBrowser({ bin: '/nonexistent/shadow-chrome', transport: 'ws', timeoutMs: 2000 }),
    (err) => err && (err.code === 'ENOENT' || /ENOENT/i.test(err.message))
  );
  const afterWs = listShadowCdpDirs();
  const leakedWs = [...afterWs].filter((d) => !beforeWs.has(d));
  assert.deepEqual(leakedWs, [], `Leaked shadow-cdp-* dirs after ws ENOENT: ${leakedWs.join(', ')}`);
});

test('Self-Test 9: launchBrowser auto transport falls back cleanly from WS error to pipe with zero leaked dirs', async (t) => {
  const tmpBase = process.env.SHADOW_E2E_TMPDIR || os.tmpdir();
  const beforeDirs = new Set(fs.readdirSync(tmpBase).filter((name) => name.startsWith('shadow-cdp-')));

  class FailingNode22WebSocket extends EventTarget {
    constructor() {
      super();
      setTimeout(() => {
        const evt = new Event('error');
        evt.message = 'Received network error or non-101 status code.';
        evt.error = new Error('Received network error or non-101 status code.');
        this.dispatchEvent(evt);
      }, 15);
    }
    close() {}
    send() {}
  }

  const browser = await launchBrowser({
    transport: 'auto',
    width: 1280,
    height: 800,
    WebSocketImpl: FailingNode22WebSocket,
  });
  t.after(() => browser.close());

  assert.equal(browser.transportUsed, 'pipe');
  const val = await browser.evaluate('1 + 1');
  assert.equal(val, 2);

  const profileDir = browser.userDataDir;
  await browser.close();
  assert.equal(fs.existsSync(profileDir), false);

  const afterDirs = new Set(fs.readdirSync(tmpBase).filter((name) => name.startsWith('shadow-cdp-')));
  const leaked = [...afterDirs].filter((d) => !beforeDirs.has(d));
  assert.deepEqual(leaked, [], `Leaked shadow-cdp-* dirs after auto fallback: ${leaked.join(', ')}`);
});

test('Self-Test 10: INT-1 & INT-2 nested div wrapper selectors work in real Chromium pipe mode', async (t) => {
  const browser = await launchBrowser({ transport: 'pipe', width: 1440, height: 900 });
  t.after(() => browser.close());

  const html = `<!doctype html>
  <html>
  <head><style>
    body { margin: 0; font-family: sans-serif; background: #07131d; color: #d8f8ff; }
    .layout { display: grid; grid-template-columns: 1fr 420px; gap: 16px; padding: 16px; }
    .bot-card { border: 1px solid #1e5f74; padding: 12px; width: 320px; height: 90px; margin-bottom: 8px; }
    .drawer { position: fixed; right: 0; top: 0; width: 340px; height: 400px; background: #0c2233; padding: 16px; display: none; }
    .drawer.open { display: block; }
  </style></head>
  <body>
    <nav><button id="navLogBtn" onclick="window.__wrongClicked = true">DISPATCH LOG</button></nav>
    <div class="layout">
      <section id="cmdSection">
        <div class="input-row">
          <input id="promptInp" type="text" placeholder="Enter command prompt" />
        </div>
        <div class="controls-row">
          <select id="targetSel">
            <option value="claude">Claude</option>
            <option value="muse">Muse</option>
            <option value="gpt">GPT</option>
            <option value="grok">Grok</option>
          </select>
          <button id="sendBtn" onclick="window.__sent = document.getElementById('promptInp').value">Send</button>
        </div>
      </section>
      <aside class="bots-panel">
        <div class="bot-card">
          <div class="bot-title">Claude</div>
          <div class="btn-wrap"><button onclick="openInsp('Claude')">Config</button></div>
        </div>
        <div class="bot-card">
          <div class="bot-title">Muse</div>
          <div class="btn-wrap"><button onclick="openInsp('Muse')">Config</button></div>
        </div>
      </aside>
    </div>
    <aside id="inspDrawer" class="drawer" role="dialog" aria-modal="true">
      <h2 id="inspTitle"></h2>
    </aside>
    <script>
      window.openInsp = (name) => {
        document.getElementById('inspTitle').textContent = name + ' Inspector';
        document.getElementById('inspDrawer').classList.add('open');
      };
    </script>
  </body>
  </html>`;

  await browser.navigate(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
  await dispatchHudPrompt(browser, { target: 'claude', prompt: 'HELLO_NESTED_DIV' });
  const sent = await browser.evaluate('window.__sent');
  const wrongClicked = await browser.evaluate('Boolean(window.__wrongClicked)');
  assert.equal(sent, 'HELLO_NESTED_DIV');
  assert.equal(wrongClicked, false);

  await openBotInspector(browser, 'Muse');
  const inspTitle = await browser.evaluate('document.getElementById("inspTitle").textContent');
  assert.equal(inspTitle, 'Muse Inspector');
});

test('Self-Test 11: HUD-5 parent overflow clipping flagged and clean 7-zone HUD passes in Chromium pipe mode', async (t) => {
  const browser = await launchBrowser({ transport: 'pipe', width: 1440, height: 900 });
  t.after(() => browser.close());

  const clippedHtml = `<!doctype html><html><body>
    <div style="width:80px;overflow:hidden;white-space:nowrap;">
      <span style="display:inline-block;">THIS_IS_VERY_LONG_CLIPPED_TEXT_INSIDE_PARENT</span>
    </div>
  </body></html>`;
  await browser.navigate(`data:text/html;charset=utf-8,${encodeURIComponent(clippedHtml)}`);
  const clippedAudit = await auditHudLayout(browser);
  assert.equal(clippedAudit.ok, false);
  assert.ok(
    clippedAudit.clippedElements.length >= 1,
    `Expected parent overflow clipping to be flagged, got ${JSON.stringify(clippedAudit)}`
  );

  const cleanHudHtml = `<!doctype html>
  <html><head><style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { width: 1440px; height: 900px; overflow: hidden; background: #051019; color: #c8f5ff; font-family: sans-serif; display: grid; grid-template-columns: 260px 1fr 340px; grid-template-rows: 130px 1fr 110px; gap: 12px; padding: 12px; }
    .z1 { grid-column: 1; grid-row: 1; }
    .z2 { grid-column: 2; grid-row: 1; display: flex; gap: 8px; align-items: center; }
    .z3 { grid-column: 3; grid-row: 1; text-align: right; }
    .z4 { grid-column: 1; grid-row: 2; display: flex; flex-direction: column; gap: 8px; }
    .z5 { grid-column: 2; grid-row: 2; display: flex; align-items: center; justify-content: center; }
    .z6 { grid-column: 3; grid-row: 2; display: flex; flex-direction: column; gap: 8px; }
    .z7 { grid-column: 1 / 4; grid-row: 3; display: flex; justify-content: space-between; align-items: center; }
    .card { padding: 8px; border: 1px solid #1b4f66; }
  </style></head>
  <body>
    <div class="z1"><div>SHADOW OS</div><div>MESH LINK</div></div>
    <div class="z2"><button>COMMAND</button><button>CLAUDE</button><input type="text" placeholder="Dispatch prompt" /><button>Send</button></div>
    <div class="z3"><div>26 NOV</div><div>ONLINE 3000</div></div>
    <div class="z4"><button>LAUNCHER 1</button><button>LAUNCHER 2</button><div>TELEMETRY</div></div>
    <div class="z5"><svg viewBox="0 0 600 600" width="380" height="380"><circle cx="300" cy="300" r="240" stroke="#0ff" fill="none"/><text x="300" y="90">H</text><text x="480" y="200">C</text><text x="480" y="400">M</text><text x="300" y="520">G</text></svg></div>
    <div class="z6"><div class="card">Claude</div><div class="card">Muse</div><div class="card">GPT</div><div class="card">Grok</div></div>
    <div class="z7"><button>PAUSE ALL</button><span>OPERATOR: SHADOW</span><button>LAUNCH</button></div>
  </body></html>`;
  await browser.navigate(`data:text/html;charset=utf-8,${encodeURIComponent(cleanHudHtml)}`);
  const zones = await auditHudZones(browser);
  for (const [k, v] of Object.entries(zones.zones)) {
    assert.equal(v.ok, true, `Clean HUD zone ${k} failed: ${JSON.stringify(v)}`);
  }
  const cleanLayout = await auditHudLayout(browser);
  assert.equal(cleanLayout.ok, true, `Clean HUD layout failed: ${JSON.stringify(cleanLayout)}`);
});

test('Self-Test 12: Standalone CR SSE normalization (SSE-2) and --self-test --tier conflict exit code 2', () => {
  const parsedCr = parseSseBuffer('event: ping\rdata: ok\r\r');
  assert.equal(parsedCr.events.length, 1);
  assert.equal(parsedCr.events[0].event, 'ping');
  assert.equal(parsedCr.events[0].data, 'ok');
  assert.equal(parsedCr.remainder, '');

  const parsedArgs = parseCliArgs(['--self-test', '--tier', '2']);
  assert.ok(parsedArgs.error);

  const conflictRes = spawnSync(process.execPath, [RUNNER_PATH, '--self-test', '--tier', '2'], {
    encoding: 'utf8',
  });
  assert.equal(conflictRes.status, 2, `Expected exit code 2, got ${conflictRes.status}: ${conflictRes.stderr}`);
  assert.match(conflictRes.stderr, /Cannot combine --self-test with --tier/i);
});

test('Self-Test 13: Regression coverage for scrollbox collision clamping, radio target lookup, multi-bot mention card, and EACCES spawn error', async (t) => {
  const browser = await launchBrowser({ transport: 'pipe', width: 1440, height: 900 });
  t.after(() => browser.close());

  // 1. Scrollbox collision clamping (bottom straddle at scrollTop=0 & top straddle at scrollTop=14) + HUD-5 clipping intact
  const scrollStraddleHtml = `<!doctype html>
  <html><head><style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { padding: 16px; background: #07131d; color: #d8f8ff; font-family: sans-serif; }
    .launcher { display: block; height: 28px; margin-bottom: 2px; }
    .feed-top { width: 300px; height: 90px; overflow-y: auto; overflow-x: hidden; border: 1px solid #1e5f74; }
    .feed-bottom { width: 300px; height: 70px; overflow-y: auto; overflow-x: hidden; border: 1px solid #1e5f74; margin-top: 16px; }
    .row { height: 28px; line-height: 28px; padding: 0 6px; }
    .below { margin-top: 2px; height: 28px; line-height: 28px; }
  </style></head>
  <body>
    <button class="launcher">LAUNCHER 1</button>
    <div id="feedTop" class="feed-top">
      <div class="row">Log entry 1</div>
      <div class="row">Log entry 2</div>
      <div class="row">Log entry 3</div>
      <div class="row">Log entry 4</div>
      <div class="row">Log entry 5</div>
    </div>
    <div id="feedBottom" class="feed-bottom">
      <div class="row">Row 1</div>
      <div class="row">Row 2</div>
      <div class="row">Row 3 straddles bottom</div>
      <div class="row">Row 4</div>
    </div>
    <div class="below">Footer label below feed</div>
    <script>
      document.getElementById('feedTop').scrollTop = 14;
      document.getElementById('feedBottom').scrollTop = 0;
    </script>
  </body></html>`;
  await browser.navigate(`data:text/html;charset=utf-8,${encodeURIComponent(scrollStraddleHtml)}`);
  const scrollAudit = await auditHudLayout(browser);
  assert.equal(scrollAudit.ok, true, `Expected scroll straddle audit ok, got ${JSON.stringify(scrollAudit)}`);
  assert.deepEqual(scrollAudit.textCollisions, []);
  assert.deepEqual(scrollAudit.clippedElements, []);

  const parentClipHtml = `<!doctype html><html><body>
    <div style="width:90px;overflow:hidden;white-space:nowrap;">
      <span style="display:inline-block;">CLIPPED_PARENT_OVERFLOW_DETECTION_STILL_ACTIVE</span>
    </div>
  </body></html>`;
  await browser.navigate(`data:text/html;charset=utf-8,${encodeURIComponent(parentClipHtml)}`);
  const parentClipAudit = await auditHudLayout(browser);
  assert.equal(parentClipAudit.ok, false);
  assert.ok(parentClipAudit.clippedElements.length >= 1);

  // 2. dispatchHudPrompt with [role="radio"] target alongside <nav><button role="tab">
  const radioHtml = `<!doctype html>
  <html><head><style>
    body { margin: 0; padding: 16px; background: #07131d; color: #d8f8ff; font-family: sans-serif; }
  </style></head>
  <body>
    <nav>
      <button role="tab" onclick="window.__tabClicked = true">MUSE</button>
      <button role="tab" onclick="window.__tabClicked = true">CLAUDE</button>
    </nav>
    <section id="cmdSection">
      <div class="targets">
        <button role="radio" onclick="window.__radioTarget = 'claude'">Claude</button>
        <button role="radio" onclick="window.__radioTarget = 'muse'">Muse</button>
      </div>
      <div class="input-row">
        <input id="radioPrompt" type="text" placeholder="Dispatch command" />
        <button onclick="window.__sent = document.getElementById('radioPrompt').value">Send</button>
      </div>
    </section>
  </body></html>`;
  await browser.navigate(`data:text/html;charset=utf-8,${encodeURIComponent(radioHtml)}`);
  await dispatchHudPrompt(browser, { target: 'muse', prompt: 'RADIO_DISPATCH_OK' });
  const radioState = await browser.evaluate(`({
    tabClicked: Boolean(window.__tabClicked),
    radioTarget: window.__radioTarget || null,
    sent: window.__sent || null
  })`);
  assert.equal(radioState.tabClicked, false);
  assert.equal(radioState.radioTarget, 'muse');
  assert.equal(radioState.sent, 'RADIO_DISPATCH_OK');

  // 3. openBotInspector on non-data-bot card mentioning two other bot names
  const multiMentionHtml = `<!doctype html>
  <html><head><style>
    body { margin: 0; background: #07131d; color: #d8f8ff; font-family: sans-serif; display: flex; justify-content: flex-end; padding: 16px; }
    .panel { width: 380px; }
    .bot-card { border: 1px solid #1e5f74; padding: 12px; margin-bottom: 10px; }
    .drawer { position: fixed; left: 0; top: 0; width: 340px; height: 320px; background: #0c2233; padding: 16px; display: none; }
    .drawer.open { display: block; }
  </style></head>
  <body>
    <aside class="panel">
      <div class="bot-card">
        <h3>Claude</h3>
        <p>Last reply: handed off from Muse and GPT</p>
        <button onclick="openInsp('Claude')">Config</button>
      </div>
      <div class="bot-card">
        <h3>Grok</h3>
        <p>Idle</p>
        <button onclick="openInsp('Grok')">Config</button>
      </div>
    </aside>
    <aside id="inspDrawer" class="drawer" role="dialog" aria-modal="true">
      <h2 id="inspTitle"></h2>
    </aside>
    <script>
      window.openInsp = (name) => {
        document.getElementById('inspTitle').textContent = name + ' Inspector';
        document.getElementById('inspDrawer').classList.add('open');
      };
    </script>
  </body></html>`;
  await browser.navigate(`data:text/html;charset=utf-8,${encodeURIComponent(multiMentionHtml)}`);
  await openBotInspector(browser, 'Claude');
  const inspTitle = await browser.evaluate('document.getElementById("inspTitle").textContent');
  assert.equal(inspTitle, 'Claude Inspector');

  const clickableCardMultiMentionHtml = `<!doctype html>
  <html><head><style>
    body { margin: 0; background: #07131d; color: #d8f8ff; font-family: sans-serif; display: flex; justify-content: flex-end; padding: 16px; }
    .panel { width: 380px; }
    .bot-card { border: 1px solid #1e5f74; padding: 12px; margin-bottom: 10px; cursor: pointer; }
    .drawer { position: fixed; left: 0; top: 0; width: 340px; height: 320px; background: #0c2233; padding: 16px; display: none; }
    .drawer.open { display: block; }
  </style></head>
  <body>
    <aside class="panel">
      <div class="bot-card" onclick="openInsp('Claude')">
        <h3>Claude</h3>
        <p>Last reply: handed off from Muse and GPT</p>
      </div>
      <div class="bot-card" onclick="openInsp('Grok')">
        <h3>Grok</h3>
        <p>Idle</p>
      </div>
    </aside>
    <aside id="inspDrawer" class="drawer" role="dialog" aria-modal="true">
      <h2 id="inspTitle"></h2>
    </aside>
    <script>
      window.openInsp = (name) => {
        document.getElementById('inspTitle').textContent = name + ' Card Inspector';
        document.getElementById('inspDrawer').classList.add('open');
      };
    </script>
  </body></html>`;
  await browser.navigate(`data:text/html;charset=utf-8,${encodeURIComponent(clickableCardMultiMentionHtml)}`);
  await openBotInspector(browser, 'Claude');
  const cardInspTitle = await browser.evaluate('document.getElementById("inspTitle").textContent');
  assert.equal(cardInspTitle, 'Claude Card Inspector');

  // 4. EACCES non-executable binary in auto transport recognizes spawn* syscall and cleans temp dirs
  const tmpBase = process.env.SHADOW_E2E_TMPDIR || os.tmpdir();
  const nonExecDir = fs.mkdtempSync(path.join(tmpBase, 'shadow-nonexec-'));
  const nonExecBin = path.join(nonExecDir, 'not-exec-chrome');
  fs.writeFileSync(nonExecBin, '#!/bin/sh\nexit 0\n', { mode: 0o644 });
  t.after(() => fs.rmSync(nonExecDir, { recursive: true, force: true }));

  const beforeDirs = new Set(fs.readdirSync(tmpBase).filter((name) => name.startsWith('shadow-cdp-')));
  await assert.rejects(
    () => launchBrowser({ bin: nonExecBin, transport: 'auto', timeoutMs: 2000 }),
    (err) => err && err.code === 'EACCES' && String(err.syscall || '').startsWith('spawn')
  );
  const afterDirs = new Set(fs.readdirSync(tmpBase).filter((name) => name.startsWith('shadow-cdp-')));
  const leaked = [...afterDirs].filter((d) => !beforeDirs.has(d));
  assert.deepEqual(leaked, []);
});
