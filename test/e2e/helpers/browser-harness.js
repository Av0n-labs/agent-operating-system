import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const KNOWN_BROWSER_CANDIDATES = () => {
  const home = os.homedir();
  return [
    {
      bin: path.join(
        home,
        'Library/Caches/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-mac-arm64/chrome-headless-shell'
      ),
      kind: 'chromium-headless-shell',
      headlessFlag: '--headless',
    },
    {
      bin: path.join(
        home,
        'Library/Caches/ms-playwright/chromium-1234/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'
      ),
      kind: 'chrome-for-testing',
      headlessFlag: '--headless=new',
    },
    {
      bin: path.join(
        home,
        'Library/Caches/ms-playwright/chromium-1140/chrome-mac/Chromium.app/Contents/MacOS/Chromium'
      ),
      kind: 'chromium',
      headlessFlag: '--headless=new',
    },
    {
      bin: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      kind: 'google-chrome',
      headlessFlag: '--headless=new',
    },
  ];
};

function isExecutableFile(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return false;
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findInPath(names) {
  for (const name of names) {
    const res = spawnSync('which', [name], { encoding: 'utf8' });
    if (res.status === 0) {
      const found = res.stdout.trim().split('\n')[0];
      if (isExecutableFile(found)) return found;
    }
  }
  return null;
}

export function discoverBrowserBinary({ env = process.env } = {}) {
  const candidates = KNOWN_BROWSER_CANDIDATES();
  const searchedList = candidates.map((c) => c.bin);

  if (env.CHROME_BIN && String(env.CHROME_BIN).trim() !== '') {
    const overridePath = String(env.CHROME_BIN).trim();
    if (!isExecutableFile(overridePath)) {
      throw new Error(
        `CHROME_BIN is set to "${overridePath}" which does not exist or is not executable. ` +
          `Unset CHROME_BIN or point it to a valid Chrome/Chromium binary. ` +
          `Standard searched paths: ${searchedList.join(', ')}`
      );
    }
    const base = path.basename(overridePath).toLowerCase();
    const isShell = base.includes('headless-shell');
    return {
      bin: overridePath,
      kind: isShell ? 'chromium-headless-shell' : 'chrome-custom',
      headlessFlag: isShell ? '--headless' : '--headless=new',
    };
  }

  for (const candidate of candidates) {
    if (isExecutableFile(candidate.bin)) {
      return candidate;
    }
  }

  const fromPath = findInPath([
    'google-chrome',
    'chromium',
    'chromium-browser',
    'chrome-headless-shell',
  ]);
  if (fromPath) {
    const isShell = path.basename(fromPath).toLowerCase().includes('headless-shell');
    return {
      bin: fromPath,
      kind: isShell ? 'chromium-headless-shell' : 'path-browser',
      headlessFlag: isShell ? '--headless' : '--headless=new',
    };
  }

  return null;
}

function removeDirWithRetry(dirPath) {
  if (!dirPath || !fs.existsSync(dirPath)) return;
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      fs.rmSync(dirPath, { recursive: true, force: true });
      return;
    } catch (err) {
      if (attempt === 9) throw err;
      const waitUntil = Date.now() + 50;
      while (Date.now() < waitUntil) {
        // wait briefly for Chrome helper processes to release profile files
      }
    }
  }
}

async function waitForExit(child, timeoutMs = 3000) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  await new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve();
      }
    };
    child.once('exit', done);
    const timer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill('SIGKILL');
        } catch {
          done();
        }
      }
    }, timeoutMs);
  });
}

function createCdpRpc({ writeMessage, closeTransport, timeoutMs = 15000 }) {
  let nextId = 1;
  const pending = new Map();
  const listeners = new Map();

  const onMessage = (rawJson) => {
    let msg;
    try {
      msg = JSON.parse(rawJson);
    } catch {
      return;
    }
    if (msg.id !== undefined) {
      const entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        entry.reject(
          new Error(`CDP error (${entry.method}): ${msg.error.message || JSON.stringify(msg.error)}`)
        );
      } else {
        entry.resolve(msg.result || {});
      }
      return;
    }

    if (msg.method) {
      const eventSet = listeners.get(msg.method);
      if (eventSet) {
        for (const fn of [...eventSet]) {
          try {
            fn(msg.params || {}, msg.sessionId || null);
          } catch {
            // isolate event listener errors
          }
        }
      }
    }
  };

  const rejectAll = (reason) => {
    for (const [id, entry] of pending.entries()) {
      pending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(reason);
    }
  };

  const send = (method, params = {}, sessionId = null, callTimeoutMs = timeoutMs) => {
    const id = nextId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CDP call timed out after ${callTimeoutMs}ms: ${method}`));
      }, callTimeoutMs);

      pending.set(id, { method, resolve, reject, timer });
      try {
        writeMessage(JSON.stringify(payload));
      } catch (err) {
        pending.delete(id);
        clearTimeout(timer);
        reject(err);
      }
    });
  };

  const on = (method, handler) => {
    if (!listeners.has(method)) listeners.set(method, new Set());
    listeners.get(method).add(handler);
    return () => listeners.get(method)?.delete(handler);
  };

  const once = (method, predicate = () => true, waitTimeoutMs = timeoutMs) => {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        off();
        reject(new Error(`Timed out after ${waitTimeoutMs}ms waiting for CDP event ${method}`));
      }, waitTimeoutMs);
      const off = on(method, (params, sessionId) => {
        if (predicate(params, sessionId)) {
          clearTimeout(timer);
          off();
          resolve({ params, sessionId });
        }
      });
    });
  };

  return { onMessage, rejectAll, send, on, once, closeTransport };
}

async function launchWithWs({
  browserInfo,
  headless,
  userDataDir,
  timeoutMs,
  WebSocketImpl = globalThis.WebSocket,
}) {
  const args = [
    ...(headless ? [browserInfo.headlessFlag] : []),
    '--remote-debugging-port=0',
    '--remote-allow-origins=*',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--no-first-run',
    '--no-default-browser-check',
    `--user-data-dir=${userDataDir}`,
    'about:blank',
  ];

  const child = spawn(browserInfo.bin, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const stderrChunks = [];
  let wsUrl = null;
  let ws = null;
  let wsUrlSettled = false;
  let wsUrlTimer = null;
  let stoppedPolling = false;

  const wsUrlPromise = new Promise((resolve, reject) => {
    const finishResolve = (url) => {
      if (wsUrlSettled) return;
      wsUrlSettled = true;
      clearTimeout(wsUrlTimer);
      resolve(url);
    };
    const finishReject = (err) => {
      if (wsUrlSettled) return;
      wsUrlSettled = true;
      clearTimeout(wsUrlTimer);
      reject(err);
    };

    wsUrlTimer = setTimeout(() => {
      finishReject(
        new Error(
          `Timed out waiting for DevTools WebSocket URL.\nSTDERR:\n${stderrChunks.join('')}`
        )
      );
    }, timeoutMs);

    const checkText = (text) => {
      const match = text.match(/DevTools listening on (ws:\/\/[^\s]+)/i);
      if (match && !wsUrl) {
        wsUrl = match[1];
        finishResolve(wsUrl);
      }
    };

    child.stderr?.on('data', (chunk) => {
      const str = chunk.toString('utf8');
      stderrChunks.push(str);
      checkText(str);
    });

    child.on('error', (err) => {
      finishReject(err);
    });

    child.once('exit', (code, signal) => {
      if (!wsUrl) {
        finishReject(
          new Error(
            `Browser exited before DevTools WebSocket was ready (code=${code}, signal=${signal}).\nSTDERR:\n${stderrChunks.join('')}`
          )
        );
      }
    });
  });

  // Also poll DevToolsActivePort as a fallback
  const activePortPath = path.join(userDataDir, 'DevToolsActivePort');
  const activePortPoll = (async () => {
    while (!stoppedPolling && !wsUrl && !wsUrlSettled) {
      if (fs.existsSync(activePortPath)) {
        try {
          const lines = fs.readFileSync(activePortPath, 'utf8').trim().split(/\r?\n/);
          if (lines.length >= 2 && Number(lines[0]) > 0) {
            return `ws://127.0.0.1:${lines[0]}${lines[1]}`;
          }
        } catch {
          // ignore partial write
        }
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    return null;
  })();

  try {
    let resolvedWsUrl;
    try {
      resolvedWsUrl = await Promise.race([
        wsUrlPromise,
        activePortPoll.then((u) => {
          if (u) {
            wsUrl = u;
            return u;
          }
          return wsUrlPromise;
        }),
      ]);
    } finally {
      stoppedPolling = true;
      clearTimeout(wsUrlTimer);
      wsUrlSettled = true;
    }

    ws = new WebSocketImpl(resolvedWsUrl);
    await new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error('WebSocket open timeout'));
      }, timeoutMs);
      ws.addEventListener(
        'open',
        () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve();
        },
        { once: true }
      );
      ws.addEventListener(
        'error',
        (evt) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          const errMsg = evt?.error?.message || evt?.message || 'WebSocket connection error';
          const err = new Error(`CDP WebSocket error: ${errMsg}`);
          if (evt?.error?.code) err.code = evt.error.code;
          reject(err);
        },
        { once: true }
      );
    });
  } catch (err) {
    if (ws) {
      try {
        ws.close();
      } catch {
        // ignore
      }
    }
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }
    await waitForExit(child, 1500);
    throw err;
  }

  const rpc = createCdpRpc({
    writeMessage: (text) => ws.send(text),
    closeTransport: () => {
      try {
        ws.close();
      } catch {
        // ignore
      }
    },
    timeoutMs,
  });

  ws.addEventListener('message', (evt) => {
    rpc.onMessage(typeof evt.data === 'string' ? evt.data : String(evt.data));
  });
  ws.addEventListener('close', () => {
    rpc.rejectAll(new Error('CDP WebSocket closed'));
  });

  return { child, rpc, transportUsed: 'ws', getStderr: () => stderrChunks.join('') };
}

async function launchWithPipe({ browserInfo, headless, userDataDir, timeoutMs }) {
  const args = [
    ...(headless ? [browserInfo.headlessFlag] : []),
    '--remote-debugging-pipe',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--no-first-run',
    '--no-default-browser-check',
    `--user-data-dir=${userDataDir}`,
    'about:blank',
  ];

  const child = spawn(browserInfo.bin, args, {
    stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'],
  });

  const writeStream = child.stdio[3];
  const readStream = child.stdio[4];
  const stderrChunks = [];
  let spawnError = null;
  child.stderr?.on('data', (chunk) => stderrChunks.push(chunk.toString('utf8')));
  writeStream?.on('error', () => {});
  readStream?.on('error', () => {});

  const rpc = createCdpRpc({
    writeMessage: (text) => {
      if (spawnError) {
        throw spawnError;
      }
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error('Browser process exited');
      }
      if (!writeStream || writeStream.writableEnded) {
        throw new Error('CDP pipe writeStream is closed');
      }
      writeStream.write(`${text}\0`);
    },
    closeTransport: () => {
      try {
        writeStream?.end();
      } catch {
        // ignore
      }
      try {
        readStream?.destroy();
      } catch {
        // ignore
      }
    },
    timeoutMs,
  });

  let pendingChunks = [];
  readStream?.on('data', (chunk) => {
    let start = 0;
    for (let i = 0; i < chunk.length; i += 1) {
      if (chunk[i] === 0) {
        pendingChunks.push(chunk.subarray(start, i));
        const frame = Buffer.concat(pendingChunks).toString('utf8');
        pendingChunks = [];
        rpc.onMessage(frame);
        start = i + 1;
      }
    }
    if (start < chunk.length) {
      pendingChunks.push(chunk.subarray(start));
    }
  });

  child.on('error', (err) => {
    spawnError = err;
    rpc.rejectAll(err);
  });

  child.once('exit', () => {
    rpc.rejectAll(spawnError || new Error('Browser process exited'));
  });

  return { child, rpc, transportUsed: 'pipe', getStderr: () => stderrChunks.join('') };
}

export async function launchBrowser(options = {}) {
  const {
    bin = null,
    headless = true,
    transport = 'auto',
    width = 1440,
    height = 900,
    timeoutMs = 15000,
    WebSocketImpl = globalThis.WebSocket,
  } = options;

  const browserInfo = bin
    ? {
        bin,
        kind: 'custom',
        headlessFlag: path.basename(bin).toLowerCase().includes('headless-shell')
          ? '--headless'
          : '--headless=new',
      }
    : discoverBrowserBinary();

  if (!browserInfo) {
    throw new Error(
      'No Chrome/Chromium binary found. Install Google Chrome or Playwright Chromium, or set CHROME_BIN.'
    );
  }

  const baseTemp = process.env.SHADOW_E2E_TMPDIR || os.tmpdir();
  fs.mkdirSync(baseTemp, { recursive: true });
  let userDataDir = fs.mkdtempSync(path.join(baseTemp, 'shadow-cdp-'));

  let session;
  try {
    if (transport === 'pipe') {
      session = await launchWithPipe({ browserInfo, headless, userDataDir, timeoutMs });
    } else if (transport === 'ws') {
      session = await launchWithWs({ browserInfo, headless, userDataDir, timeoutMs, WebSocketImpl });
    } else {
      try {
        session = await launchWithWs({ browserInfo, headless, userDataDir, timeoutMs, WebSocketImpl });
      } catch (err) {
        const msg = String(err?.message || '');
        const isBinarySpawnError =
          String(err?.syscall || '').startsWith('spawn') || err?.code === 'ENOENT';
        const isWsFallbackEligible =
          !isBinarySpawnError &&
          (['EPERM', 'EACCES', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT'].includes(err?.code) ||
            /EPERM|Received network error or non-101 status code|CDP WebSocket error|WebSocket open timeout|WebSocket connection error|Timed out waiting for DevTools WebSocket URL|Browser exited before DevTools WebSocket was ready/i.test(
              msg
            ));
        if (isWsFallbackEligible) {
          // launchWithWs already terminated child before rejecting; remove failed WS profile and retry with pipe
          removeDirWithRetry(userDataDir);
          userDataDir = fs.mkdtempSync(path.join(baseTemp, 'shadow-cdp-'));
          session = await launchWithPipe({ browserInfo, headless, userDataDir, timeoutMs });
        } else {
          throw err;
        }
      }
    }
  } catch (err) {
    removeDirWithRetry(userDataDir);
    throw err;
  }

  const { child, rpc, transportUsed, getStderr } = session;

  const consoleErrors = [];
  const pageErrors = [];
  const logErrors = [];
  const failedNetwork = [];
  const requestUrlById = new Map();

  try {
    const targetsRes = await rpc.send('Target.getTargets');
    let pageTarget = (targetsRes.targetInfos || []).find((t) => t.type === 'page');
    if (!pageTarget) {
      const created = await rpc.send('Target.createTarget', { url: 'about:blank' });
      pageTarget = { targetId: created.targetId };
    }

    const { sessionId: pageSessionId } = await rpc.send('Target.attachToTarget', {
      targetId: pageTarget.targetId,
      flatten: true,
    });

    const sendPage = (method, params = {}, customSessionId = pageSessionId) =>
      rpc.send(method, params, customSessionId);

    rpc.on('Runtime.consoleAPICalled', (params) => {
      if (params.type === 'error' || params.type === 'assert') {
        const argsText = (params.args || [])
          .map((a) => a.value ?? a.description ?? a.type ?? '')
          .join(' ');
        consoleErrors.push({ type: params.type, text: argsText });
      }
    });

    rpc.on('Runtime.exceptionThrown', (params) => {
      const details = params.exceptionDetails || {};
      const text =
        details.exception?.description ||
        details.text ||
        'Uncaught page exception';
      pageErrors.push({ text, lineNumber: details.lineNumber, columnNumber: details.columnNumber });
    });

    rpc.on('Log.entryAdded', (params) => {
      const entry = params.entry || {};
      if (entry.level === 'error') {
        logErrors.push({ source: entry.source, text: entry.text, url: entry.url });
      }
    });

    rpc.on('Network.requestWillBeSent', (params) => {
      if (params.requestId && params.request?.url) {
        requestUrlById.set(params.requestId, params.request.url);
      }
    });

    rpc.on('Network.responseReceived', (params) => {
      const status = params.response?.status;
      const url = params.response?.url || '';
      if (typeof status === 'number' && status >= 400 && !url.endsWith('/favicon.ico')) {
        failedNetwork.push({ url, status, statusText: params.response?.statusText || '' });
      }
    });

    rpc.on('Network.loadingFailed', (params) => {
      if (params.canceled) return;
      const url = requestUrlById.get(params.requestId) || '';
      if (url.endsWith('/favicon.ico')) return;
      failedNetwork.push({ url, errorText: params.errorText || 'loadingFailed' });
    });

    await sendPage('Page.enable');
    await sendPage('Runtime.enable');
    await sendPage('Log.enable');
    await sendPage('DOM.enable');
    await sendPage('Network.enable');
    await sendPage('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    });

    const evaluate = async (expression, { awaitPromise = true } = {}) => {
      const res = await sendPage('Runtime.evaluate', {
        expression,
        awaitPromise,
        returnByValue: true,
      });
      if (res.exceptionDetails) {
        const msg =
          res.exceptionDetails.exception?.description ||
          res.exceptionDetails.text ||
          'Runtime.evaluate exception';
        throw new Error(`Page evaluation failed: ${msg}`);
      }
      return res.result?.value;
    };

    const setViewport = async (w, h) => {
      await sendPage('Emulation.setDeviceMetricsOverride', {
        width: w,
        height: h,
        deviceScaleFactor: 1,
        mobile: false,
      });
    };

    const navigate = async (url, { timeoutMs: navTimeoutMs = 12000 } = {}) => {
      const loadPromise = rpc.once('Page.loadEventFired', () => true, navTimeoutMs);
      const navRes = await sendPage('Page.navigate', { url });
      if (navRes.errorText) {
        loadPromise.catch(() => {});
        throw new Error(`Page navigation failed (${navRes.errorText}) for ${url}`);
      }
      await loadPromise;
      const deadline = Date.now() + navTimeoutMs;
      while (Date.now() < deadline) {
        const state = await evaluate('document.readyState');
        if (state === 'complete') break;
        await new Promise((r) => setTimeout(r, 30));
      }
      await new Promise((r) => setTimeout(r, 120));
    };

    const getBoundingBox = async (selector) => {
      return evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return null;
        const style = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        const visible = style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity) !== 0 && r.width > 0 && r.height > 0;
        return {
          x: r.x,
          y: r.y,
          width: r.width,
          height: r.height,
          top: r.top,
          right: r.right,
          bottom: r.bottom,
          left: r.left,
          visible,
          text: (el.innerText || el.textContent || '').trim(),
        };
      })()`);
    };

    const click = async (selector) => {
      await evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) throw new Error('Element not found for click: ' + ${JSON.stringify(selector)});
        el.scrollIntoView({ block: 'center', inline: 'center' });
      })()`);
      const box = await getBoundingBox(selector);
      if (!box || !box.visible) {
        throw new Error(`Element not visible for click: ${selector}`);
      }
      const x = box.x + box.width / 2;
      const y = box.y + box.height / 2;
      await sendPage('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      await sendPage('Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x,
        y,
        button: 'left',
        clickCount: 1,
      });
      await sendPage('Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x,
        y,
        button: 'left',
        clickCount: 1,
      });
    };

    const type = async (selector, value, { clear = true } = {}) => {
      const ok = await evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return false;
        el.scrollIntoView({ block: 'center', inline: 'center' });
        el.focus();
        if (${Boolean(clear)}) {
          el.value = '';
          el.dispatchEvent(new Event('input', { bubbles: true }));
        }
        return true;
      })()`);
      if (!ok) throw new Error(`Element not found for type: ${selector}`);

      const text = String(value ?? '');
      if (text.length > 0) {
        await sendPage('Input.insertText', { text });
      }
      await evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return;
        if (el.value !== ${JSON.stringify(text)}) {
          el.value = ${JSON.stringify(text)};
        }
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
    };

    const pressKey = async (key = 'Escape') => {
      await sendPage('Input.dispatchKeyEvent', { type: 'keyDown', key });
      await sendPage('Input.dispatchKeyEvent', { type: 'keyUp', key });
    };

    const waitForSelector = async (selector, { visible = true, timeoutMs: waitTimeoutMs = 5000 } = {}) => {
      const deadline = Date.now() + waitTimeoutMs;
      while (Date.now() < deadline) {
        const box = await getBoundingBox(selector);
        if (box && (!visible || box.visible)) {
          return box;
        }
        await new Promise((r) => setTimeout(r, 40));
      }
      throw new Error(`Timed out after ${waitTimeoutMs}ms waiting for selector "${selector}"`);
    };

    const waitForFunction = async (expression, { timeoutMs: waitTimeoutMs = 5000, pollMs = 50 } = {}) => {
      const deadline = Date.now() + waitTimeoutMs;
      let lastErr = null;
      while (Date.now() < deadline) {
        try {
          const val = await evaluate(expression);
          if (val) return val;
        } catch (err) {
          lastErr = err;
        }
        await new Promise((r) => setTimeout(r, pollMs));
      }
      throw new Error(
        `Timed out after ${waitTimeoutMs}ms waiting for condition${lastErr ? `: ${lastErr.message}` : ''}`
      );
    };

    const screenshot = async ({ path: outPath = null, fullPage = false } = {}) => {
      const params = { format: 'png' };
      if (fullPage) {
        params.captureBeyondViewport = true;
      }
      const res = await sendPage('Page.captureScreenshot', params);
      const buf = Buffer.from(res.data, 'base64');
      if (outPath) {
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        fs.writeFileSync(outPath, buf);
      }
      return buf;
    };

    let closed = false;
    const close = async () => {
      if (closed) return;
      closed = true;
      try {
        await rpc.send('Browser.close', {}, null, 1500);
      } catch {
        // ignore if already closing
      }
      rpc.closeTransport();
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
      }
      await waitForExit(child, 2000);
      removeDirWithRetry(userDataDir);
    };

    return {
      browserInfo,
      transportUsed,
      userDataDir,
      pageSessionId,
      getStderr,
      send: sendPage,
      sendBrowser: (method, params = {}) => rpc.send(method, params, null),
      setViewport,
      navigate,
      evaluate,
      getBoundingBox,
      click,
      type,
      pressKey,
      waitForSelector,
      waitForFunction,
      screenshot,
      getErrors: () => ({
        consoleErrors: [...consoleErrors],
        pageErrors: [...pageErrors],
        logErrors: [...logErrors],
        failedNetwork: [...failedNetwork],
      }),
      clearErrors: () => {
        consoleErrors.length = 0;
        pageErrors.length = 0;
        logErrors.length = 0;
        failedNetwork.length = 0;
      },
      close,
    };
  } catch (err) {
    rpc.closeTransport();
    try {
      child.kill('SIGKILL');
    } catch {
      // ignore
    }
    await waitForExit(child, 1500);
    removeDirWithRetry(userDataDir);
    throw err;
  }
}
