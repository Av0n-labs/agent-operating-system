import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { Readable, Writable } from 'node:stream';
import { createOrchestratorServer } from '../src/app.js';

const FORBIDDEN_LEGACY_PATTERNS = [
  { label: 'JARVIS', regex: /\bJARVIS\b/i },
  { label: 'Alan', regex: /\bAlan\b/i },
  { label: 'Paris', regex: /\bParis\b/i },
  { label: 'iTunes', regex: /\biTunes\b/i },
  { label: 'uTorrent', regex: /\buTorrent\b/i },
  { label: 'µTorrent', regex: /µTorrent/i },
  { label: 'Joigny-sur-Meuse', regex: /\bJoigny-sur-Meuse\b/i },
  { label: 'Blue Marlin', regex: /\bBlue Marlin\b/i },
  { label: 'MASTER-PC', regex: /\bMASTER-PC\b/i },
  { label: 'Agent Orchestrator OS', regex: /\bAgent Orchestrator OS\b/i },
  { label: 'CORBEILLE', regex: /\bCORBEILLE\b/i },
  { label: 'Télécharges', regex: /T[ée]l[ée]charges/i },
];

function discoverBrowserBinary() {
  const home = os.homedir();
  const candidates = [
    {
      bin: path.join(
        home,
        'Library/Caches/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-mac-arm64/chrome-headless-shell'
      ),
      headlessFlag: '--headless',
    },
    {
      bin: path.join(
        home,
        'Library/Caches/ms-playwright/chromium-1234/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'
      ),
      headlessFlag: '--headless=new',
    },
    {
      bin: path.join(
        home,
        'Library/Caches/ms-playwright/chromium-1140/chrome-mac/Chromium.app/Contents/MacOS/Chromium'
      ),
      headlessFlag: '--headless=new',
    },
    {
      bin: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      headlessFlag: '--headless=new',
    },
  ];

  const isExec = (p) => {
    try {
      if (!p || !fs.existsSync(p)) return false;
      fs.accessSync(p, fs.constants.X_OK);
      return fs.statSync(p).isFile();
    } catch {
      return false;
    }
  };

  if (process.env.CHROME_BIN && isExec(process.env.CHROME_BIN.trim())) {
    const p = process.env.CHROME_BIN.trim();
    return {
      bin: p,
      headlessFlag: p.toLowerCase().includes('headless-shell') ? '--headless' : '--headless=new',
    };
  }
  for (const c of candidates) {
    if (isExec(c.bin)) return c;
  }
  for (const name of ['google-chrome', 'chromium', 'chromium-browser', 'chrome-headless-shell']) {
    const res = spawnSync('which', [name], { encoding: 'utf8' });
    if (res.status === 0) {
      const p = res.stdout.trim().split('\n')[0];
      if (isExec(p)) {
        return {
          bin: p,
          headlessFlag: p.toLowerCase().includes('headless-shell') ? '--headless' : '--headless=new',
        };
      }
    }
  }
  return null;
}

async function createIsolatedBackend(tmpRoot) {
  const dataDir = path.join(tmpRoot, 'data');
  const reposDir = path.join(tmpRoot, 'repos');
  const appsDir = path.join(tmpRoot, 'apps');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(reposDir, { recursive: true });
  fs.mkdirSync(appsDir, { recursive: true });

  const { server, orchestrator } = await createOrchestratorServer({
    dataDir,
    reposDir,
    appsDir,
    host: '127.0.0.1',
    port: 3000,
    fetchImpl: async () => {
      throw new Error('Upstream network disabled in isolated HUD test');
    },
    execFileImpl: (_cmd, _args, _opts, cb) => {
      const callback = typeof _opts === 'function' ? _opts : cb;
      if (callback) callback(new Error('CLI disabled in isolated HUD test'), '', '');
    },
  });

  let mode = 'pipe-bridge';
  let baseUrl = 'http://127.0.0.1:3000';
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', reject);
        resolve();
      });
    });
    const addr = server.address();
    baseUrl = `http://127.0.0.1:${addr.port}`;
    const health = await fetch(`${baseUrl}/api/health`);
    if (health.ok) {
      mode = 'live-tcp';
    } else {
      server.close();
    }
  } catch {
    try {
      server.close();
    } catch {
      // ignore
    }
    mode = 'pipe-bridge';
    baseUrl = 'http://127.0.0.1:3000';
  }

  return { server, orchestrator, mode, baseUrl };
}

function dispatchToInProcessServer(server, orchestrator, { method, url, headers = {}, postData = '' }) {
  return new Promise((resolve) => {
    const parsedUrl = new URL(url);
    if (method === 'GET' && parsedUrl.pathname === '/api/events') {
      const payload = `retry: 60000\nevent: state\ndata: ${JSON.stringify(orchestrator.getPublicState())}\n\n`;
      resolve({
        status: 200,
        headers: {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache, no-transform',
        },
        bodyBuffer: Buffer.from(payload, 'utf8'),
      });
      return;
    }

    const req = new Readable({
      read() {
        if (postData) {
          this.push(Buffer.from(postData, 'utf8'));
        }
        this.push(null);
      },
    });
    req.method = method || 'GET';
    req.url = parsedUrl.pathname + parsedUrl.search;
    req.headers = { ...headers, host: parsedUrl.host };
    req.socket = { remoteAddress: '127.0.0.1' };

    const chunks = [];
    let statusCode = 200;
    const outHeaders = {};
    const res = new Writable({
      write(chunk, _enc, cb) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        cb();
      },
    });
    res.setHeader = (k, v) => {
      outHeaders[String(k)] = String(v);
    };
    res.getHeader = (k) => outHeaders[String(k)];
    res.writeHead = (code, hdrs = {}) => {
      statusCode = code;
      for (const [k, v] of Object.entries(hdrs)) {
        outHeaders[String(k)] = String(v);
      }
      return res;
    };
    res.on('finish', () => {
      resolve({
        status: statusCode,
        headers: outHeaders,
        bodyBuffer: Buffer.concat(chunks),
      });
    });

    server.emit('request', req, res);
  });
}

function launchCdpBrowser(browserInfo, userDataDir) {
  const args = [
    browserInfo.headlessFlag,
    '--remote-debugging-pipe',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-extensions',
    `--user-data-dir=${userDataDir}`,
    'about:blank',
  ];

  const child = spawn(browserInfo.bin, args, {
    stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'],
  });

  const cmdOut = child.stdio[3];
  const cmdIn = child.stdio[4];
  let nextId = 1;
  const pending = new Map();
  const listeners = new Map();
  let buf = Buffer.alloc(0);

  cmdIn.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    let idx;
    while ((idx = buf.indexOf(0)) !== -1) {
      const raw = buf.subarray(0, idx).toString('utf8');
      buf = buf.subarray(idx + 1);
      if (!raw.trim()) continue;
      let msg;
      try {
        msg = JSON.parse(raw);
      } catch {
        continue;
      }
      if (msg.id !== undefined) {
        const entry = pending.get(msg.id);
        if (entry) {
          pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.error) {
            entry.reject(new Error(`CDP ${entry.method}: ${msg.error.message}`));
          } else {
            entry.resolve(msg.result || {});
          }
        }
      } else if (msg.method) {
        const set = listeners.get(msg.method);
        if (set) {
          for (const fn of [...set]) {
            fn(msg.params || {}, msg.sessionId || null);
          }
        }
      }
    }
  });

  const send = (method, params = {}, sessionId = null, timeoutMs = 15000) => {
    const id = nextId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, timeoutMs);
      pending.set(id, { method, resolve, reject, timer });
      cmdOut.write(JSON.stringify(payload) + '\0');
    });
  };

  const on = (method, fn) => {
    if (!listeners.has(method)) listeners.set(method, new Set());
    listeners.get(method).add(fn);
    return () => listeners.get(method)?.delete(fn);
  };

  const close = async () => {
    for (const [, entry] of pending) {
      clearTimeout(entry.timer);
    }
    pending.clear();
    try {
      await send('Browser.close', {}, null, 2000);
    } catch {
      // ignore
    }
    if (child.exitCode === null && child.signalCode === null) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 1500);
        child.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
        try {
          child.kill('SIGKILL');
        } catch {
          clearTimeout(timer);
          resolve();
        }
      });
    }
  };

  return { send, on, close, child };
}

async function createPageController(cdp, { server, orchestrator, bridgeMode }) {
  const { targetInfos } = await cdp.send('Target.getTargets');
  let pageTarget = targetInfos.find((t) => t.type === 'page');
  if (!pageTarget) {
    const created = await cdp.send('Target.createTarget', { url: 'about:blank' });
    pageTarget = { targetId: created.targetId };
  }
  const { sessionId } = await cdp.send('Target.attachToTarget', {
    targetId: pageTarget.targetId,
    flatten: true,
  });

  const consoleErrors = [];
  const pageErrors = [];
  const failedRequests = [];

  cdp.on('Runtime.consoleAPICalled', (params, sid) => {
    if (sid !== sessionId) return;
    if (params.type === 'error' || params.type === 'assert') {
      const text = (params.args || []).map((a) => a.value ?? a.description ?? '').join(' ');
      consoleErrors.push(text);
    }
  });
  cdp.on('Runtime.exceptionThrown', (params, sid) => {
    if (sid !== sessionId) return;
    pageErrors.push(params.exceptionDetails?.exception?.description || params.exceptionDetails?.text || 'Exception');
  });
  cdp.on('Log.entryAdded', (params, sid) => {
    if (sid !== sessionId) return;
    if (params.entry?.level === 'error') {
      consoleErrors.push(params.entry.text || 'Log error');
    }
  });
  cdp.on('Network.responseReceived', (params, sid) => {
    if (sid !== sessionId) return;
    const url = params.response?.url || '';
    if (url.endsWith('/favicon.ico')) return;
    if (params.response?.status >= 400) {
      failedRequests.push(`${params.response.status} ${url}`);
    }
  });
  cdp.on('Network.loadingFailed', (params, sid) => {
    if (sid !== sessionId) return;
    if (params.canceled) return;
    if (params.errorText === 'net::ERR_ABORTED') return;
    failedRequests.push(`FAILED ${params.errorText}`);
  });

  await cdp.send('Page.enable', {}, sessionId);
  await cdp.send('Runtime.enable', {}, sessionId);
  await cdp.send('Log.enable', {}, sessionId);
  await cdp.send('Network.enable', {}, sessionId);

  if (bridgeMode) {
    await cdp.send(
      'Fetch.enable',
      { patterns: [{ urlPattern: 'http://127.0.0.1:3000/*', requestStage: 'Request' }] },
      sessionId
    );
    cdp.on('Fetch.requestPaused', async (params, sid) => {
      if (sid !== sessionId) return;
      try {
        const res = await dispatchToInProcessServer(server, orchestrator, {
          method: params.request.method,
          url: params.request.url,
          headers: params.request.headers || {},
          postData: params.request.postData || '',
        });
        const responseHeaders = Object.entries(res.headers).map(([name, value]) => ({
          name,
          value: String(value),
        }));
        await cdp.send(
          'Fetch.fulfillRequest',
          {
            requestId: params.requestId,
            responseCode: res.status,
            responseHeaders,
            body: res.bodyBuffer.toString('base64'),
          },
          sessionId
        );
      } catch {
        try {
          await cdp.send(
            'Fetch.failRequest',
            { requestId: params.requestId, errorReason: 'Failed' },
            sessionId
          );
        } catch {
          // ignore
        }
      }
    });
  }

  const evaluate = async (expression) => {
    const res = await cdp.send(
      'Runtime.evaluate',
      { expression, awaitPromise: true, returnByValue: true },
      sessionId
    );
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'Eval error');
    }
    return res.result?.value;
  };

  const setViewport = async (width, height) => {
    await cdp.send(
      'Emulation.setDeviceMetricsOverride',
      { width, height, deviceScaleFactor: 1, mobile: false },
      sessionId
    );
  };

  const navigate = async (url) => {
    await cdp.send('Page.navigate', { url }, sessionId);
    await waitFor(
      () => evaluate('document.readyState === "complete" && document.body.innerText.includes("Claude")'),
      8000
    );
  };

  const click = async (selector) => {
    const box = await evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      el.scrollIntoView({ block: 'center', inline: 'center' });
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    assert.ok(box, `Element not found for click: ${selector}`);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x, y: box.y }, sessionId);
    await cdp.send(
      'Input.dispatchMouseEvent',
      { type: 'mousePressed', x: box.x, y: box.y, button: 'left', clickCount: 1 },
      sessionId
    );
    await cdp.send(
      'Input.dispatchMouseEvent',
      { type: 'mouseReleased', x: box.x, y: box.y, button: 'left', clickCount: 1 },
      sessionId
    );
  };

  const type = async (selector, text, { clear = true } = {}) => {
    await evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) throw new Error('Input not found: ' + ${JSON.stringify(selector)});
      el.focus();
      if (${JSON.stringify(clear)}) {
        el.value = '';
        el.dispatchEvent(new Event('input', { bubbles: true }));
      }
    })()`);
    if (text) {
      await cdp.send('Input.insertText', { text }, sessionId);
    }
    await evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (el) {
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      }
    })()`);
  };

  const screenshot = async (outPath) => {
    const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' }, sessionId);
    fs.writeFileSync(outPath, Buffer.from(data, 'base64'));
  };

  return {
    sessionId,
    consoleErrors,
    pageErrors,
    failedRequests,
    evaluate,
    setViewport,
    navigate,
    click,
    type,
    screenshot,
    pressEscape: async () => {
      await cdp.send(
        'Input.dispatchKeyEvent',
        { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 },
        sessionId
      );
      await cdp.send(
        'Input.dispatchKeyEvent',
        { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 },
        sessionId
      );
    },
  };
}

async function waitFor(fn, timeoutMs = 5000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const ok = await fn();
      if (ok) return true;
    } catch {
      // retry until timeout
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

function runHudZoneAndLayoutAudit(page) {
  const fn = () => {
    const W = window.innerWidth;
    const H = window.innerHeight;
    const scrollWidth = document.documentElement.scrollWidth;

    const isVis = (el) => {
      if (!el || el.nodeType !== 1) return false;
      let cur = el;
      while (cur && cur.nodeType === 1) {
        const st = getComputedStyle(cur);
        if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
        if (cur.getAttribute('aria-hidden') === 'true') return false;
        cur = cur.parentElement;
      }
      const r = el.getBoundingClientRect();
      return r.width > 1 && r.height > 1 && r.right > 0 && r.bottom > 0 && r.left < W && r.top < H;
    };

    const allVis = Array.from(document.querySelectorAll('body *')).filter(isVis);
    const leafText = allVis.filter((el) =>
      Array.from(el.childNodes).some((n) => n.nodeType === 3 && n.textContent.trim().length > 0)
    );
    const inRegion = (el, x0, x1, y0, y1) => {
      const r = el.getBoundingClientRect();
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      return cx >= x0 * W && cx <= x1 * W && cy >= y0 * H && cy <= y1 * H;
    };

    const zone1 = leafText.filter((el) => inRegion(el, 0, 0.36, 0, 0.28) && /SHADOW/i.test(el.textContent || ''));
    const zone2 = allVis.filter(
      (el) => inRegion(el, 0.14, 0.86, 0, 0.36) && (/^(button|a|input|select|textarea)$/i.test(el.tagName) || el.getAttribute('role') === 'tab')
    );
    const zone3 = leafText.filter((el) => inRegion(el, 0.64, 1.0, 0, 0.28) && /(ONLINE|SYNC|\d{1,2})/i.test(el.textContent || ''));
    const zone4 = allVis.filter((el) => inRegion(el, 0, 0.33, 0.14, 0.90) && (el.tagName.toLowerCase() === 'svg' || el.tagName.toLowerCase() === 'button'));
    const coreSvgs = allVis
      .filter((el) => el.tagName.toLowerCase() === 'svg' && inRegion(el, 0.22, 0.78, 0.18, 0.86))
      .map((s) => {
        const r = s.getBoundingClientRect();
        return {
          id: s.id,
          w: r.width,
          h: r.height,
          vb: s.getAttribute('viewBox') || '',
          texts: s.querySelectorAll('text').length,
        };
      })
      .filter((s) => s.w >= 180 && s.h >= 180);
    const zone6Text = leafText.filter((el) => inRegion(el, 0.58, 1.0, 0.10, 0.92)).map((e) => e.textContent.trim()).join(' ');
    const zone6Bots = ['Claude', 'Muse', 'GPT', 'Grok', 'Gemini'].filter((n) => new RegExp('\\b' + n + '\\b', 'i').test(zone6Text));
    const zone7 = allVis.filter((el) => inRegion(el, 0, 1.0, 0.76, 1.0) && (el.tagName.toLowerCase() === 'button' || el.tagName.toLowerCase() === 'svg' || leafText.includes(el)));

    const candidates = [];
    for (const el of allVis) {
      if (el.closest('svg')) continue;
      const tag = el.tagName.toLowerCase();
      const isCtrl = ['button', 'input', 'select', 'textarea', 'a'].includes(tag);
      if (!isCtrl && !leafText.includes(el)) continue;
      const r = el.getBoundingClientRect();
      candidates.push({
        el,
        rect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height },
        label: (el.innerText || el.value || tag).trim().slice(0, 32),
      });
    }

    const overlaps = (a, b) => {
      const xo = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
      const yo = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
      if (xo <= 3 || yo <= 3) return false;
      const minA = Math.min(a.width * a.height, b.width * b.height);
      return minA > 0 && (xo * yo) / minA > 0.15;
    };

    const textCollisions = [];
    for (let i = 0; i < candidates.length; i += 1) {
      for (let j = i + 1; j < candidates.length; j += 1) {
        if (candidates[i].el.contains(candidates[j].el) || candidates[j].el.contains(candidates[i].el)) continue;
        if (overlaps(candidates[i].rect, candidates[j].rect)) {
          textCollisions.push([candidates[i].label, candidates[j].label]);
        }
      }
    }

    const svgTexts = Array.from(document.querySelectorAll('svg text'))
      .filter((t) => isVis(t) && (t.textContent || '').trim().length > 0)
      .map((t) => {
        const r = t.getBoundingClientRect();
        return { el: t, rect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }, label: t.textContent.trim() };
      });
    const svgCollisions = [];
    for (let i = 0; i < svgTexts.length; i += 1) {
      for (let j = i + 1; j < svgTexts.length; j += 1) {
        if (overlaps(svgTexts[i].rect, svgTexts[j].rect)) {
          svgCollisions.push([svgTexts[i].label, svgTexts[j].label]);
        }
      }
    }

    const clipped = [];
    for (const c of candidates) {
      const tag = c.el.tagName.toLowerCase();
      if (tag === 'input' || tag === 'textarea') continue;
      const st = getComputedStyle(c.el);
      if (st.textOverflow === 'ellipsis') continue;
      if (st.overflowX === 'hidden' && c.el.clientWidth > 0 && c.el.scrollWidth > c.el.clientWidth + 6) {
        clipped.push({ label: c.label, sw: c.el.scrollWidth, cw: c.el.clientWidth });
        continue;
      }
      let anc = c.el.parentElement;
      while (anc && anc !== document.body && anc !== document.documentElement) {
        const ast = getComputedStyle(anc);
        if (ast.textOverflow === 'ellipsis') break;
        if (ast.overflowX === 'hidden' && anc.clientWidth > 0) {
          const ar = anc.getBoundingClientRect();
          const isVerticalScroll = ast.overflowY === 'auto' || ast.overflowY === 'scroll';
          const outV = isVerticalScroll && (c.rect.bottom > ar.bottom + 2 || c.rect.top < ar.top - 2);
          if (!outV && (c.rect.right > ar.right + 6 || c.rect.left < ar.left - 6)) {
            clipped.push({ label: c.label, sw: Math.round(c.rect.width), cw: Math.round(ar.width), anc: true });
            break;
          }
        }
        anc = anc.parentElement;
      }
    }

    return {
      W,
      H,
      scrollWidth,
      horizontalOverflow: scrollWidth > W + 2,
      zone1Ok: zone1.length > 0,
      zone2Ok: zone2.length >= 2,
      zone3Ok: zone3.length > 0,
      zone4Ok: zone4.length >= 2,
      coreSvgs,
      zone5Ok: coreSvgs.some((s) => /0\s+0\s+600\s+600/.test(s.vb) && Math.abs(s.w - s.h) <= 45 && s.texts >= 4),
      zone6Ok: zone6Bots.length === 5,
      zone7Ok: zone7.length >= 2,
      textCollisions,
      svgCollisions,
      clipped,
      bodyText: document.body.innerText,
      title: document.title,
    };
  };
  return page.evaluate(`(${fn.toString()})()`);
}

test('SHADOW OS 7-Zone HUD browser layout, branding, and interactive verification', async (t) => {
  const browserInfo = discoverBrowserBinary();
  assert.ok(browserInfo, 'Headless Chromium/Chrome binary must be installed');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-hud-test-'));
  const userDataDir = path.join(tmpRoot, 'chrome-profile');
  fs.mkdirSync(userDataDir, { recursive: true });

  const backend = await createIsolatedBackend(tmpRoot);
  const cdp = launchCdpBrowser(browserInfo, userDataDir);

  t.after(async () => {
    await cdp.close();
    try {
      backend.orchestrator?.shutdown?.();
    } catch {
      // ignore
    }
    try {
      backend.server?.close?.();
    } catch {
      // ignore
    }
    for (let attempt = 0; attempt < 10; attempt += 1) {
      try {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 80));
      }
    }
  });

  const page = await createPageController(cdp, {
    server: backend.server,
    orchestrator: backend.orchestrator,
    bridgeMode: backend.mode === 'pipe-bridge',
  });

  const screenshotDir = process.env.SHADOW_HUD_SCREENSHOT_DIR || (process.env.SHADOW_HUD_SCREENSHOT ? path.dirname(process.env.SHADOW_HUD_SCREENSHOT) : tmpRoot);
  fs.mkdirSync(screenshotDir, { recursive: true });

  await page.setViewport(1440, 900);
  await page.navigate(backend.baseUrl);
  await new Promise((r) => setTimeout(r, 250));

  // 1. Check all 3 desktop viewports: 1440x900, 1280x800, 1920x1080
  for (const [w, h] of [
    [1440, 900],
    [1280, 800],
    [1920, 1080],
  ]) {
    await page.setViewport(w, h);
    await new Promise((r) => setTimeout(r, 150));
    const audit = await runHudZoneAndLayoutAudit(page);

    assert.equal(audit.horizontalOverflow, false, `${w}x${h} horizontal overflow: ${audit.scrollWidth}`);
    assert.equal(audit.zone1Ok, true, `${w}x${h} Zone 1 missing SHADOW`);
    assert.equal(audit.zone2Ok, true, `${w}x${h} Zone 2 missing controls`);
    assert.equal(audit.zone3Ok, true, `${w}x${h} Zone 3 missing date/status`);
    assert.equal(audit.zone4Ok, true, `${w}x${h} Zone 4 missing left rail`);
    assert.equal(audit.zone5Ok, true, `${w}x${h} Zone 5 missing 600x600 core SVG: coreSvgs=${JSON.stringify(audit.coreSvgs)} console=${JSON.stringify(page.consoleErrors)} page=${JSON.stringify(page.pageErrors)} failed=${JSON.stringify(page.failedRequests)}`);
    assert.equal(audit.zone6Ok, true, `${w}x${h} Zone 6 missing all 4 bots`);
    assert.equal(audit.zone7Ok, true, `${w}x${h} Zone 7 missing bottom bar`);
    assert.deepEqual(audit.textCollisions, [], `${w}x${h} text collisions`);
    assert.deepEqual(audit.svgCollisions, [], `${w}x${h} SVG text collisions`);
    assert.deepEqual(audit.clipped, [], `${w}x${h} clipped non-ellipsized labels`);

    for (const { label, regex } of FORBIDDEN_LEGACY_PATTERNS) {
      assert.equal(regex.test(audit.title + '\n' + audit.bodyText), false, `Forbidden legacy term "${label}" found`);
    }

    // Tier 5 S5 & S6 layout checks at 1440x900 and 1280x800
    if (w === 1440 || w === 1280) {
      const tier5Metrics = await page.evaluate(`(() => {
        const radar = document.getElementById('z4MeshRadar');
        const kicker = radar?.querySelector('.z4-radar-meta .hud-kicker');
        const radarRect = radar?.getBoundingClientRect();
        const kickerRect = kicker?.getBoundingClientRect();
        const radarLines = Array.from(radar?.querySelectorAll('.z4-radar-line') || []).map((el) => ({
          text: el.textContent?.trim(),
          sw: el.scrollWidth,
          cw: el.clientWidth,
          right: el.getBoundingClientRect().right,
        }));

        const zone6 = document.getElementById('zone6RightPanel');
        const qWrap = zone6?.querySelector('.z6-queue-wrap');
        const taskQueue = document.getElementById('z6TaskQueue');
        const rateBanner = document.getElementById('z6RateBanner');
        const z6Rect = zone6?.getBoundingClientRect();
        const qWrapRect = qWrap?.getBoundingClientRect();

        return {
          kickerScrollWidth: kicker?.scrollWidth || 0,
          kickerClientWidth: kicker?.clientWidth || 0,
          kickerRight: kickerRect?.right || 0,
          radarRight: radarRect?.right || 0,
          radarLines,
          bannerHidden: rateBanner?.classList.contains('hidden') || false,
          z6BottomGap: (z6Rect?.bottom || 0) - (qWrapRect?.bottom || 0),
          taskQueueClientHeight: taskQueue?.clientHeight || 0,
        };
      })()`);

      assert.ok(
        tier5Metrics.kickerScrollWidth <= tier5Metrics.kickerClientWidth,
        `${w}x${h} S5: LOCAL MESH RADAR kicker overflow (${tier5Metrics.kickerScrollWidth} > ${tier5Metrics.kickerClientWidth})`
      );
      assert.ok(
        tier5Metrics.kickerRight <= tier5Metrics.radarRight - 6,
        `${w}x${h} S5: LOCAL MESH RADAR kicker touches right border (${tier5Metrics.kickerRight} vs ${tier5Metrics.radarRight})`
      );
      for (const ln of tier5Metrics.radarLines) {
        assert.ok(ln.sw <= ln.cw, `${w}x${h} S5: Radar line "${ln.text}" overflow (${ln.sw} > ${ln.cw})`);
      }

      assert.equal(tier5Metrics.bannerHidden, true, `${w}x${h} S6: Rate banner should initially be hidden`);
      assert.ok(
        tier5Metrics.z6BottomGap <= 12,
        `${w}x${h} S6: Zone 6 dead bottom void (${tier5Metrics.z6BottomGap}px > 12px)`
      );
      assert.ok(
        tier5Metrics.taskQueueClientHeight >= 140,
        `${w}x${h} S6: #z6TaskQueue collapsed (${tier5Metrics.taskQueueClientHeight}px < 140px)`
      );

      // Verify #corePrimaryMetric displaying "100%" stays cleanly centered inside the core without colliding with #coreStatusCaption or #coreHostPill
      const coreOverlap = await page.evaluate(`(() => {
        const metric = document.getElementById('corePrimaryMetric');
        const cap = document.getElementById('coreStatusCaption');
        const pill = document.getElementById('coreHostPill');
        const orig = metric.textContent;
        metric.textContent = '100%';
        const mRect = metric.getBoundingClientRect();
        const cRect = cap.getBoundingClientRect();
        const pRect = pill.getBoundingClientRect();
        metric.textContent = orig;
        const overlapCap = Math.max(0, Math.min(mRect.bottom, cRect.bottom) - Math.max(mRect.top, cRect.top));
        const overlapPill = Math.max(0, Math.min(mRect.bottom, pRect.bottom) - Math.max(mRect.top, pRect.top));
        return { overlapCap, overlapPill };
      })()`);
      assert.equal(coreOverlap.overlapCap, 0, `${w}x${h} #corePrimaryMetric overlaps #coreStatusCaption`);
      assert.equal(coreOverlap.overlapPill, 0, `${w}x${h} #corePrimaryMetric overlaps #coreHostPill`);
    }

    if (w === 1440 || w === 1280) {
      const shotPath =
        w === 1440 && process.env.SHADOW_HUD_SCREENSHOT
          ? process.env.SHADOW_HUD_SCREENSHOT
          : path.join(screenshotDir, `shadow-hud-${w}x${h}.png`);
      await page.screenshot(shotPath);
      assert.ok(fs.existsSync(shotPath) && fs.statSync(shotPath).size > 5000, `Screenshot captured at ${w}x${h}`);
    }
  }

  await page.setViewport(1440, 900);

  // 2. Whitespace prompt guard
  await page.type('#cmdPromptInput', '   ');
  await page.click('#cmdSendBtn');
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(backend.orchestrator.getPublicState().commandQueue.length, 0, 'Whitespace prompt must not dispatch');

  // 3. Single-bot prompt dispatch + central hub shift/shrink + borderless reply stream
  const coreBefore = await page.evaluate(`(() => {
    const r = document.getElementById('shadowCoreSvg')?.getBoundingClientRect();
    return r ? { top: r.top, width: r.width, height: r.height } : null;
  })()`);
  const singlePrompt = 'Verify HUD telemetry routing for Claude';
  await page.type('#cmdPromptInput', singlePrompt);
  await page.click('#cmdSendBtn');
  await waitFor(async () => {
    const ok = await page.evaluate(`(() => {
      const z5 = document.getElementById('zone5CenterCore');
      const stream = document.getElementById('centerChatStream');
      const core = document.getElementById('shadowCoreSvg')?.getBoundingClientRect();
      return Boolean(
        z5?.classList.contains('has-replies') &&
        stream?.innerText.includes(${JSON.stringify(singlePrompt)}) &&
        stream?.querySelector('.chat-reply-text') &&
        !stream?.querySelector('.chat-reply-text.is-pending') &&
        core && core.width <= 170
      );
    })()`);
    return ok;
  });
  await new Promise((r) => setTimeout(r, 600));
  const replyAudit = await page.evaluate(`(() => {
    const core = document.getElementById('shadowCoreSvg')?.getBoundingClientRect();
    const vp = document.getElementById('centerChatViewport');
    const vpRect = vp?.getBoundingClientRect();
    const vpStyle = vp ? getComputedStyle(vp) : null;
    const turn = document.querySelector('#centerChatStream .chat-turn');
    const turnStyle = turn ? getComputedStyle(turn) : null;
    const replyEl = document.querySelector('#centerChatStream .chat-reply-text');
    const replyStyle = replyEl ? getComputedStyle(replyEl) : null;
    return {
      coreAfter: core ? { top: core.top, bottom: core.bottom, width: core.width } : null,
      vpTop: vpRect?.top || 0,
      vpHeight: vpRect?.height || 0,
      vpBg: vpStyle?.backgroundColor,
      vpBorder: vpStyle?.borderTopWidth,
      vpShadow: vpStyle?.boxShadow,
      vpRadius: vpStyle?.borderRadius,
      turnBg: turnStyle?.backgroundColor,
      turnBorder: turnStyle?.borderTopWidth,
      replyBg: replyStyle?.backgroundColor,
      replyBorder: replyStyle?.borderTopWidth,
      replyTextLen: replyEl?.textContent?.trim().length || 0,
    };
  })()`);
  assert.ok(replyAudit.coreAfter.top < coreBefore.top, 'Central hub must shift up when reply arrives');
  assert.ok(replyAudit.coreAfter.width < coreBefore.width * 0.5, 'Central hub must shrink when reply arrives');
  assert.ok(replyAudit.vpTop >= replyAudit.coreAfter.bottom - 2, 'Middle reply stream must sit cleanly below shifted hub');
  assert.ok(replyAudit.vpHeight >= 350, 'Middle reply area must have ample vertical space');
  assert.ok(replyAudit.replyTextLen > 10, 'Worded reply must render in middle stream');
  assert.equal(replyAudit.vpBg, 'rgba(0, 0, 0, 0)', 'Reply viewport must have no background box');
  assert.equal(replyAudit.vpBorder, '0px', 'Reply viewport must have no border');
  assert.equal(replyAudit.vpShadow, 'none', 'Reply viewport must have no shadow box');
  assert.equal(replyAudit.vpRadius, '0px', 'Reply viewport must have no geometric radius');
  assert.equal(replyAudit.turnBg, 'rgba(0, 0, 0, 0)', 'Chat turn must have no background box');
  assert.equal(replyAudit.turnBorder, '0px', 'Chat turn must have no border');
  assert.equal(replyAudit.replyBg, 'rgba(0, 0, 0, 0)', 'Reply text must have no background box');
  assert.equal(replyAudit.replyBorder, '0px', 'Reply text must have no border');

  // 4. 4-Bot Broadcast dispatch + 25+ line top vanish & smooth cursor wheel scroll history check
  await page.evaluate(`(() => {
    const sel = document.getElementById('cmdTargetSelect');
    sel.value = 'all';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  const broadcastPrompt = 'Broadcast mesh sync check';
  await page.type('#cmdPromptInput', broadcastPrompt);
  await page.click('#cmdSendBtn');
  await waitFor(async () => {
    const q = backend.orchestrator.getPublicState().commandQueue;
    return q.some((item) => item.type === 'broadcast' && item.prompt === broadcastPrompt);
  });

  // Dispatch one more multi-bot broadcast to exceed 25 lines and verify top-vanish + mouseWheel scroll-down history
  await page.type('#cmdPromptInput', 'Generate multi-line mesh status overview across all models');
  await page.click('#cmdSendBtn');
  await waitFor(async () => {
    return page.evaluate(`(() => {
      const vp = document.getElementById('centerChatViewport');
      return Boolean(
        vp &&
        vp.scrollHeight > vp.clientHeight + 80 &&
        vp.scrollTop > 10 &&
        vp.classList.contains('has-top-vanish')
      );
    })()`);
  });

  const beforeWheelScrollTop = await page.evaluate('document.getElementById("centerChatViewport").scrollTop');
  const vpBox = await page.evaluate(`(() => {
    const r = document.getElementById('centerChatViewport').getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  await cdp.send(
    'Input.dispatchMouseEvent',
    { type: 'mouseMoved', x: vpBox.x, y: vpBox.y },
    page.sessionId
  );
  await cdp.send(
    'Input.dispatchMouseEvent',
    { type: 'mouseWheel', x: vpBox.x, y: vpBox.y, deltaX: 0, deltaY: -240 },
    page.sessionId
  );
  await waitFor(async () => {
    const curTop = await page.evaluate('document.getElementById("centerChatViewport").scrollTop');
    return curTop < beforeWheelScrollTop - 20;
  });
  const afterWheelState = await page.evaluate(`(() => {
    const vp = document.getElementById('centerChatViewport');
    return { scrollTop: vp.scrollTop, mask: getComputedStyle(vp).maskImage || getComputedStyle(vp).webkitMaskImage };
  })()`);
  assert.ok(afterWheelState.scrollTop < beforeWheelScrollTop, 'Cursor wheel scroll inside chat must scroll history down');
  assert.match(afterWheelState.mask, /linear-gradient/i, 'Top vanish gradient mask must be applied');
  if (process.env.SHADOW_HUD_SCREENSHOT_DIR) {
    await page.screenshot(path.join(screenshotDir, 'shadow-hud-reply-stream.png'));
  }

  // 5. SSE / state draft preservation while background probe updates bots
  await page.type('#cmdPromptInput', 'Drafting command');
  await backend.orchestrator.performBotAction('claude', { action: 'probe' });
  await new Promise((r) => setTimeout(r, 150));
  const draftState = await page.evaluate(`(() => ({
    val: document.getElementById('cmdPromptInput')?.value,
    focused: document.activeElement?.id === 'cmdPromptInput'
  }))()`);
  assert.equal(draftState.val, 'Drafting command', 'Draft input must survive background state updates');
  assert.equal(draftState.focused, true, 'Input focus must survive background state updates');

  // 6. Bot Inspector open, immediate visibility of Config + MCP + Skills, and masked apiKey persistence
  await page.click('[data-bot-config="claude"]');
  await waitFor(async () => {
    return page.evaluate(`(() => {
      const ov = document.getElementById('inspectorOverlay');
      if (!ov || ov.classList.contains('hidden')) return false;
      const model = document.getElementById('inspModelInput');
      const sys = document.getElementById('inspSysInput');
      const key = document.getElementById('inspApiKeyInput');
      const save = document.getElementById('inspSaveConfigBtn');
      const txt = ov.innerText;
      return Boolean(model && sys && key && save && /MCP SERVERS/i.test(txt) && /SKILLS/i.test(txt));
    })()`);
  });

  const secretKey = 'sk-test-hud-secret-9876';
  await page.type('#inspApiKeyInput', secretKey);
  await page.click('#inspSaveConfigBtn');
  await waitFor(async () => {
    const txt = await page.evaluate('document.getElementById("inspMaskedKeyBadge")?.innerText || ""');
    return txt.includes('sk-...9876');
  });

  // Verify raw secret never exposed in DOM or /api/state
  const afterSave = await page.evaluate('document.body.innerText');
  assert.equal(afterSave.includes(secretKey), false, 'Raw API key must never appear in DOM');
  const publicStateJson = JSON.stringify(backend.orchestrator.getPublicState());
  assert.equal(publicStateJson.includes(secretKey), false, 'Raw API key must never appear in public state');

  // Reload and verify maskedKey persists while raw secret stays hidden
  await page.navigate(backend.baseUrl);
  await page.click('[data-bot-config="claude"]');
  await waitFor(async () => {
    const txt = await page.evaluate('document.getElementById("inspMaskedKeyBadge")?.innerText || ""');
    return txt.includes('sk-...9876');
  });
  const reloadedDom = await page.evaluate('document.body.innerText');
  assert.equal(reloadedDom.includes(secretKey), false, 'Raw API key must remain hidden after reload');
  await page.pressEscape();
  await waitFor(() => page.evaluate('document.getElementById("inspectorOverlay").classList.contains("hidden")'));

  // 7. Central hub view switching, bottom composer, slideable sidebars, & active LLM load/token check
  const hudStructure = await page.evaluate(`(() => ({
    hasTopTabs: Boolean(document.getElementById('hudCategoryTabs')),
    hasTopMatrix: Boolean(document.querySelector('.z2-matrix')),
    hasLeftMeters: Boolean(document.querySelector('.z4-meters')),
    hasLeftLaunchers: Boolean(document.getElementById('z4Launchers')),
    hasRightChannels: Boolean(document.querySelector('.z6-channels')),
    hasBottomDock: Boolean(document.getElementById('z7QuickDock')),
    hasBottomWaveform: Boolean(document.getElementById('z7Waveform')),
    composerInBottomBar: Boolean(document.querySelector('#zone7BottomBar #commandDispatchForm')),
    clockInTopRight: Boolean(document.querySelector('#zone3DateBadge #z7Clock')),
    uptimeInTopRight: Boolean(document.querySelector('#zone3DateBadge #z7Uptime')),
    pauseInTopRight: Boolean(document.querySelector('#zone3DateBadge #z7PauseAllBtn')),
    hubLoadLabel: document.getElementById('coreLoadLabel')?.textContent?.trim() || '',
    hubTokenLabel: document.getElementById('coreTokenLabel')?.textContent?.trim() || '',
  }))()`);
  assert.equal(hudStructure.hasTopTabs, false, 'Top duplicate category tabs must be removed');
  assert.equal(hudStructure.hasTopMatrix, false, 'Top 4-column matrix box must be removed');
  assert.equal(hudStructure.hasLeftMeters, false, 'Left LED meter stack must be removed');
  assert.equal(hudStructure.hasLeftLaunchers, false, 'Left duplicate launchers must be removed');
  assert.equal(hudStructure.hasRightChannels, false, 'Right duplicate channel buttons must be removed');
  assert.equal(hudStructure.hasBottomDock, false, 'Bottom duplicate quick dock must be removed');
  assert.equal(hudStructure.hasBottomWaveform, false, 'Bottom moving waveform animation must be removed');
  assert.equal(hudStructure.composerInBottomBar, true, 'Prompt composer must live in #zone7BottomBar');
  assert.equal(hudStructure.clockInTopRight, true, 'Clock must be merged into #zone3DateBadge');
  assert.equal(hudStructure.uptimeInTopRight, true, 'Uptime must be merged into #zone3DateBadge');
  assert.equal(hudStructure.pauseInTopRight, true, 'System controls must be merged into #zone3DateBadge');
  assert.match(hudStructure.hubLoadLabel, /LOAD/i, 'Central hub must show active LLM load');
  assert.match(hudStructure.hubTokenLabel, /TOKEN/i, 'Central hub must show active LLM token');

  // Hover-triggered side pop-out buttons & Antigravity card/hub check
  const agTelemetry = await page.evaluate('document.querySelector(\'[data-bot-telemetry="antigravity"]\')?.textContent?.trim() || ""');
  assert.match(agTelemetry, /TOK .*REQ .*LOAD/i, 'Antigravity card must show Token, Request, and Load telemetry');

  // Slide-hide left & right side panels via panel header buttons, edge restore handles, and Zone 2 HIDE/SHOW SIDES pill
  await page.click('#hideLeftPanelBtn');
  await page.click('#hideRightPanelBtn');
  await waitFor(() => page.evaluate(`(() => {
    const band = document.getElementById('hudMainBand');
    const lb = document.getElementById('toggleLeftPanelBtn');
    const rb = document.getElementById('toggleRightPanelBtn');
    const both = document.getElementById('toggleBothPanelsBtn');
    return Boolean(
      band?.classList.contains('is-left-collapsed') &&
      band?.classList.contains('is-right-collapsed') &&
      Number(getComputedStyle(lb).opacity) > 0.5 &&
      Number(getComputedStyle(rb).opacity) > 0.5 &&
      both?.textContent?.trim() === 'Show sides'
    );
  })()`));
  await new Promise((r) => setTimeout(r, 340));
  const collapsedAudit = await runHudZoneAndLayoutAudit(page);
  assert.equal(collapsedAudit.horizontalOverflow, false, 'Side panels collapsed must not cause overflow');
  assert.deepEqual(collapsedAudit.textCollisions, [], 'Side panels collapsed must have zero text collisions');
  if (process.env.SHADOW_HUD_SCREENSHOT_DIR) {
    await page.screenshot(path.join(screenshotDir, 'shadow-hud-sides-hidden.png'));
  }

  // Restore via edge buttons
  await page.click('#toggleLeftPanelBtn');
  await page.click('#toggleRightPanelBtn');
  await waitFor(() => page.evaluate(`(() => {
    const band = document.getElementById('hudMainBand');
    const both = document.getElementById('toggleBothPanelsBtn');
    return Boolean(
      !band?.classList.contains('is-left-collapsed') &&
      !band?.classList.contains('is-right-collapsed') &&
      both?.textContent?.trim() === 'Hide sides'
    );
  })()`));

  // Toggle both side panels together via Zone 2 HIDE SIDES / SHOW SIDES pill
  await page.click('#toggleBothPanelsBtn');
  await waitFor(() => page.evaluate(`(() => {
    const band = document.getElementById('hudMainBand');
    return band?.classList.contains('is-left-collapsed') && band?.classList.contains('is-right-collapsed');
  })()`));
  await page.click('#toggleBothPanelsBtn');
  await waitFor(() => page.evaluate(`(() => {
    const band = document.getElementById('hudMainBand');
    return !band?.classList.contains('is-left-collapsed') && !band?.classList.contains('is-right-collapsed');
  })()`));

  for (const act of ['tab:MCP', 'tab:SKILLS', 'tab:RUNS']) {
    await page.click(`#shadowCoreSvg [data-wedge-action="${act}"]`);
    const audit = await runHudZoneAndLayoutAudit(page);
    assert.equal(audit.horizontalOverflow, false, `Central hub ${act} caused overflow`);
    const inspOpen = await page.evaluate('!document.getElementById("inspectorOverlay")?.classList.contains("hidden")');
    if (inspOpen) {
      await page.pressEscape();
      await waitFor(() => page.evaluate('document.getElementById("inspectorOverlay").classList.contains("hidden")'));
    }
  }

  // 8. Repo Modal open/close
  await page.click('#hudQuickPills [data-quick="clone"]');
  await waitFor(() => page.evaluate(`(() => {
    const ov = document.getElementById('repoModalOverlay');
    const inp = document.getElementById('repoUrlInput');
    return ov && !ov.classList.contains('hidden') && inp && inp.getBoundingClientRect().width > 80;
  })()`));
  await page.click('#closeRepoModalBtn');
  await waitFor(() => page.evaluate('document.getElementById("repoModalOverlay").classList.contains("hidden")'));

  // 8b. Tier 5 WB-12: #cmdTargetSelect change syncs ui.selectedBotId for Inspector & Central Hub bot selection
  await page.evaluate(`(() => {
    const sel = document.getElementById('cmdTargetSelect');
    sel.value = 'grok';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await page.click('#cmdEditConfigBtn');
  await waitFor(() => page.evaluate(`(() => {
    const ov = document.getElementById('inspectorOverlay');
    const name = document.getElementById('drawerBotName')?.textContent?.trim();
    return ov && !ov.classList.contains('hidden') && name === 'Grok';
  })()`));

  // 8c. Tier 5 WB-10: Empty #inspTempInput / #inspMaxTokensInput fail form.checkValidity() and preserve config
  const wb10Check = await page.evaluate(`(() => {
    const form = document.getElementById('inspectorConfigForm');
    const temp = document.getElementById('inspTempInput');
    const maxTok = document.getElementById('inspMaxTokensInput');
    const origTemp = temp.value;
    const origMaxTok = maxTok.value;
    temp.value = '';
    const invalidWhenTempEmpty = form.checkValidity() === false;
    temp.value = origTemp;
    maxTok.value = '';
    const invalidWhenMaxTokEmpty = form.checkValidity() === false;
    maxTok.value = origMaxTok;
    return {
      tempRequired: temp.hasAttribute('required'),
      maxTokRequired: maxTok.hasAttribute('required'),
      invalidWhenTempEmpty,
      invalidWhenMaxTokEmpty,
    };
  })()`);
  assert.equal(wb10Check.tempRequired, true, 'WB-10: #inspTempInput must be required');
  assert.equal(wb10Check.maxTokRequired, true, 'WB-10: #inspMaxTokensInput must be required');
  assert.equal(wb10Check.invalidWhenTempEmpty, true, 'WB-10: empty temperature must fail checkValidity()');
  assert.equal(wb10Check.invalidWhenMaxTokEmpty, true, 'WB-10: empty maxTokens must fail checkValidity()');

  // 8d. Tier 5 WB-11: Adding MCP server & Skill updates heading counts dynamically
  const beforeCounts = await page.evaluate(`(() => ({
    mcp: document.getElementById('inspMcpHeading')?.textContent?.trim(),
    skills: document.getElementById('inspSkillsHeading')?.textContent?.trim(),
  }))()`);
  await page.type('#addMcpForm input[name="name"]', 'Tier5ProbeMCP');
  await page.type('#addMcpForm input[name="endpoint"]', 'npx -y @probe/mcp');
  await page.click('#addMcpForm button[type="submit"]');
  await waitFor(async () => {
    const txt = await page.evaluate('document.getElementById("inspMcpHeading")?.textContent?.trim() || ""');
    return txt !== beforeCounts.mcp && txt.includes('MCP SERVERS (');
  });
  await page.type('#addSkillForm input[name="name"]', 'Tier5ProbeSkill');
  await page.click('#addSkillForm button[type="submit"]');
  await waitFor(async () => {
    const txt = await page.evaluate('document.getElementById("inspSkillsHeading")?.textContent?.trim() || ""');
    return txt !== beforeCounts.skills && txt.includes('SKILLS (');
  });

  await page.pressEscape();
  await waitFor(() => page.evaluate('document.getElementById("inspectorOverlay").classList.contains("hidden")'));

  // 8e. Tier 5 S6 with #z6RateBanner visible: layout remains clean without overflow
  await page.click('#hudQuickPills [data-quick="sim-429"]');
  await waitFor(() => page.evaluate('!document.getElementById("z6RateBanner")?.classList.contains("hidden")'));
  const bannerVisibleAudit = await runHudZoneAndLayoutAudit(page);
  assert.equal(bannerVisibleAudit.horizontalOverflow, false, 'S6 banner-visible horizontal overflow');
  assert.deepEqual(bannerVisibleAudit.textCollisions, [], 'S6 banner-visible text collisions');

  // 8f. Capabilities Studio Drawer: Claude Code + Cortex/ASMOSS + J Router + Voice + Obsidian + Customization
  await page.click('#cmdSystemBtn');
  await waitFor(() => page.evaluate('!document.getElementById("capabilitiesOverlay")?.classList.contains("hidden")'));
  for (const capTab of ['backends', 'router', 'voice', 'obsidian', 'customize']) {
    await page.click(`#capTabs [data-cap-tab="${capTab}"]`);
    const bodyLen = await page.evaluate('document.getElementById("capabilitiesBody")?.innerText?.trim().length || 0');
    assert.ok(bodyLen > 20, `Capabilities tab "${capTab}" must render content`);
  }
  await page.type('#capabilitiesBody input[name="custOperator"]', 'HUNTER');
  await page.click('#capCustomizeForm button[type="submit"]');
  await waitFor(() => page.evaluate('document.getElementById("z3OperatorName")?.textContent?.trim() === "HUNTER"'));
  await page.pressEscape();
  await waitFor(() => page.evaluate('document.getElementById("capabilitiesOverlay").classList.contains("hidden")'));

  // 8g. OpenJarvis Studio Drawer: open via Zone 2 pill & switch across all 6 tabs
  await page.click('#hudQuickPills [data-quick="openjarvis"]');
  await waitFor(() => page.evaluate('!document.getElementById("openjarvisOverlay")?.classList.contains("hidden")'));
  for (const ojTab of ['core', 'agents', 'memory', 'traces', 'connectors', 'security']) {
    await page.click(`#ojTabs [data-oj-tab="${ojTab}"]`);
    const ojBodyLen = await page.evaluate('document.getElementById("openjarvisBody")?.innerText?.trim().length || 0');
    assert.ok(ojBodyLen > 20, `OpenJarvis Studio tab "${ojTab}" must render content`);
  }
  await page.pressEscape();
  await waitFor(() => page.evaluate('document.getElementById("openjarvisOverlay").classList.contains("hidden")'));

  // 9. Zero console/page/network errors
  assert.deepEqual(page.consoleErrors, [], 'Expected zero console errors');
  assert.deepEqual(page.pageErrors, [], 'Expected zero page errors');
  assert.deepEqual(page.failedRequests, [], 'Expected zero failed network requests');
});
