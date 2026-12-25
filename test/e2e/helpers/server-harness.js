import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const WORKSPACE_ROOT = path.resolve(__dirname, '..', '..', '..');

const AMBIENT_KEY_ENV_VARS = [
  'ANTHROPIC_API_KEY',
  'CLAUDE_API_KEY',
  'OPENAI_API_KEY',
  'XAI_API_KEY',
  'GROK_API_KEY',
  'MUSE_API_KEY',
  'MUSE_ENDPOINT',
  'MUSE_API_URL',
];

export function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function waitFor(predicate, timeoutMs = 8000, intervalMs = 40) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await predicate();
      if (value) return value;
    } catch (err) {
      lastError = err;
    }
    await delay(intervalMs);
  }
  const suffix = lastError ? ` (last error: ${lastError.message})` : '';
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition${suffix}`);
}

export async function allocateFreePort(host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, host, () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((closeErr) => {
        if (closeErr) reject(closeErr);
        else resolve(port);
      });
    });
  });
}

function removeDirWithRetry(dirPath) {
  if (!dirPath || !fs.existsSync(dirPath)) return;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      fs.rmSync(dirPath, { recursive: true, force: true });
      return;
    } catch (err) {
      if (attempt === 7) throw err;
      const waitUntil = Date.now() + 35;
      while (Date.now() < waitUntil) {
        // brief synchronous backoff for child file descriptor release
      }
    }
  }
}

export function createIsolatedDirs(prefix = 'shadow-e2e-') {
  const baseTemp = process.env.SHADOW_E2E_TMPDIR || os.tmpdir();
  fs.mkdirSync(baseTemp, { recursive: true });
  const root = fs.mkdtempSync(path.join(baseTemp, prefix));
  const dataDir = path.join(root, 'data');
  const reposDir = path.join(root, 'managed-repos');
  const appsDir = path.join(root, 'generated-apps');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(reposDir, { recursive: true });
  fs.mkdirSync(appsDir, { recursive: true });

  return {
    root,
    dataDir,
    reposDir,
    appsDir,
    cleanup() {
      removeDirWithRetry(root);
    },
  };
}

async function terminateProcess(child, graceMs = 3000) {
  if (!child) return;
  if (child.exitCode !== null || child.signalCode !== null) return;

  await new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (!settled) {
        settled = true;
        clearTimeout(killTimer);
        resolve();
      }
    };

    child.once('exit', finish);
    try {
      child.kill('SIGTERM');
    } catch {
      finish();
      return;
    }

    const killTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill('SIGKILL');
        } catch {
          finish();
        }
      }
    }, graceMs);
  });
}

export async function startShadowServer(options = {}) {
  const {
    tempDirs = null,
    host = '127.0.0.1',
    port = 'ephemeral',
    env = {},
    ollamaHost = 'http://127.0.0.1:59999',
    startupTimeoutMs = 10000,
    clearApiKeys = true,
    scriptPath = path.join(WORKSPACE_ROOT, 'server.js'),
  } = options;

  const dirs = tempDirs || createIsolatedDirs();
  const maxAttempts = port === 'ephemeral' ? 3 : 1;
  let lastError = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const requestedPort = port === 'ephemeral' ? await allocateFreePort(host) : Number(port);
    let activePort = requestedPort;
    const stdoutChunks = [];
    const stderrChunks = [];

    const childEnv = { ...process.env };
    if (clearApiKeys) {
      for (const key of AMBIENT_KEY_ENV_VARS) {
        delete childEnv[key];
      }
    }
    Object.assign(childEnv, {
      HOST: host,
      PORT: String(requestedPort),
      OLLAMA_HOST: ollamaHost,
      DATA_DIR: dirs.dataDir,
      ORCHESTRATOR_DATA_DIR: dirs.dataDir,
      SHADOW_DATA_DIR: dirs.dataDir,
      REPOS_DIR: dirs.reposDir,
      APPS_DIR: dirs.appsDir,
      ...env,
    });

    const child = spawn(process.execPath, [scriptPath], {
      cwd: dirs.root,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let exitedEarly = false;
    let exitInfo = null;
    child.on('exit', (code, signal) => {
      exitedEarly = true;
      exitInfo = { code, signal };
    });

    child.stdout?.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      stdoutChunks.push(text);
      const m = text.match(/listening on https?:\/\/[^:\s]+:([1-9]\d*)/i);
      if (m) {
        activePort = Number(m[1]);
      }
    });
    child.stderr?.on('data', (chunk) => {
      stderrChunks.push(chunk.toString('utf8'));
    });

    let ready = false;
    const deadline = Date.now() + startupTimeoutMs;

    while (Date.now() < deadline) {
      if (exitedEarly) {
        break;
      }
      if (activePort > 0) {
        try {
          const res = await fetch(`http://${host}:${activePort}/api/health`, {
            signal: AbortSignal.timeout(800),
          });
          if (res.status === 200) {
            ready = true;
            break;
          }
        } catch {
          // still starting up
        }
      }
      await delay(50);
    }

    if (ready) {
      let stopped = false;
      const handle = {
        baseUrl: `http://${host}:${activePort}`,
        host,
        port: activePort,
        dirs,
        process: child,
        getStdout: () => stdoutChunks.join(''),
        getStderr: () => stderrChunks.join(''),
        async stop({ keepData = false } = {}) {
          if (!stopped) {
            stopped = true;
            await terminateProcess(child);
          }
          if (!keepData) {
            dirs.cleanup();
          }
        },
        async restart(overrideOpts = {}) {
          await handle.stop({ keepData: true });
          return startShadowServer({
            ...options,
            ...overrideOpts,
            tempDirs: dirs,
          });
        },
      };
      return handle;
    }

    const processExitedBeforeReady = exitedEarly;
    const capturedExitInfo = exitInfo;
    await terminateProcess(child, 500);
    const stderrText = stderrChunks.join('');
    const stdoutText = stdoutChunks.join('');

    if (
      processExitedBeforeReady &&
      port === 'ephemeral' &&
      attempt < maxAttempts &&
      /EADDRINUSE/i.test(stderrText)
    ) {
      lastError = new Error(`EADDRINUSE on attempt ${attempt} (port ${requestedPort})`);
      continue;
    }

    if (!tempDirs) {
      dirs.cleanup();
    }

    const reason = processExitedBeforeReady
      ? `process exited early (code=${capturedExitInfo?.code}, signal=${capturedExitInfo?.signal})`
      : `readiness timeout after ${startupTimeoutMs}ms`;
    throw new Error(
      `Shadow server failed to start (${reason}).\nSTDOUT:\n${stdoutText}\nSTDERR:\n${stderrText}`
    );
  }

  if (!tempDirs) {
    dirs.cleanup();
  }
  throw lastError || new Error('Shadow server failed to start');
}

function readHttpBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function matchOverride(matcher, reqInfo) {
  if (!matcher) return true;
  if (typeof matcher === 'function') return Boolean(matcher(reqInfo));
  if (matcher instanceof RegExp) return matcher.test(reqInfo.path);
  if (typeof matcher === 'string') return reqInfo.path.includes(matcher);
  return false;
}

export async function createMockUpstreamServer() {
  const requests = [];
  const queuedResponses = [];
  let defaultMode = 'ok';

  const server = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    const rawBody = await readHttpBody(req);
    let parsedBody = null;
    if (rawBody.trim()) {
      try {
        parsedBody = JSON.parse(rawBody);
      } catch {
        parsedBody = rawBody;
      }
    }

    const reqInfo = {
      method: req.method || 'GET',
      url: req.url || '/',
      path: urlObj.pathname,
      headers: { ...req.headers },
      body: parsedBody,
      rawBody,
      ts: new Date().toISOString(),
    };
    requests.push(reqInfo);

    const queueIdx = queuedResponses.findIndex((item) => matchOverride(item.matcher, reqInfo));
    if (queueIdx !== -1) {
      const [override] = queuedResponses.splice(queueIdx, 1);
      if (override.delayMs > 0) {
        await delay(override.delayMs);
      }
      const status = override.status ?? 200;
      const headers = {
        'Content-Type': 'application/json; charset=utf-8',
        ...(override.headers || {}),
      };
      const payload =
        override.body === undefined
          ? '{}'
          : typeof override.body === 'string'
            ? override.body
            : JSON.stringify(override.body);
      res.writeHead(status, headers);
      res.end(payload);
      return;
    }

    if (defaultMode === 'rate_limit') {
      res.writeHead(429, {
        'Content-Type': 'application/json; charset=utf-8',
        'Retry-After': '1',
      });
      res.end(
        JSON.stringify({
          error: {
            type: 'rate_limit_error',
            message: 'Mock upstream rate limit exceeded (429)',
          },
        })
      );
      return;
    }

    if (defaultMode === 'error') {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: { message: 'Mock upstream simulated 500 error' } }));
      return;
    }

    if (reqInfo.method === 'GET' && reqInfo.path === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ models: [{ name: 'muse-local:latest' }] }));
      return;
    }

    if (reqInfo.method === 'POST' && reqInfo.path.endsWith('/v1/messages')) {
      const userPrompt = parsedBody?.messages?.at(-1)?.content || 'ping';
      const contentText = `Mock Claude upstream reply: ${typeof userPrompt === 'string' ? userPrompt : JSON.stringify(userPrompt)}`;
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          id: 'msg_mock_claude',
          type: 'message',
          role: 'assistant',
          model: parsedBody?.model || 'claude-mock',
          content: [{ type: 'text', text: contentText }],
          usage: { input_tokens: 14, output_tokens: 22 },
        })
      );
      return;
    }

    if (reqInfo.method === 'POST' && reqInfo.path.endsWith('/v1/chat/completions')) {
      const userPrompt = parsedBody?.messages?.at(-1)?.content || 'ping';
      const contentText = `Mock ChatCompletions reply: ${typeof userPrompt === 'string' ? userPrompt : JSON.stringify(userPrompt)}`;
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl_mock_1',
          object: 'chat.completion',
          model: parsedBody?.model || 'mock-chat-model',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: contentText },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 12, completion_tokens: 20, total_tokens: 32 },
        })
      );
      return;
    }

    if (reqInfo.method === 'POST' && reqInfo.path.endsWith('/api/chat')) {
      const userPrompt = parsedBody?.messages?.at(-1)?.content || 'ping';
      const contentText = `Mock Muse chat reply: ${typeof userPrompt === 'string' ? userPrompt : JSON.stringify(userPrompt)}`;
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          model: parsedBody?.model || 'muse-local',
          message: { role: 'assistant', content: contentText },
          done: true,
          eval_count: 18,
        })
      );
      return;
    }

    if (reqInfo.method === 'POST' && reqInfo.path.endsWith('/api/generate')) {
      const userPrompt = parsedBody?.prompt || 'ping';
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          model: parsedBody?.model || 'muse-local',
          response: `Mock Muse generate reply: ${userPrompt}`,
          done: true,
        })
      );
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: `Mock upstream route not found: ${reqInfo.method} ${reqInfo.path}` }));
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const baseUrl = `http://127.0.0.1:${port}`;

  return {
    baseUrl,
    port,
    urls: {
      claude: `${baseUrl}/v1/messages`,
      gpt: `${baseUrl}/openai/v1/chat/completions`,
      grok: `${baseUrl}/xai/v1/chat/completions`,
      chatCompletions: `${baseUrl}/v1/chat/completions`,
      muse: `${baseUrl}/api/chat`,
      ollama: baseUrl,
    },
    queueResponse(matcher, spec = {}) {
      queuedResponses.push({ matcher, ...spec });
    },
    setDefaultMode(mode) {
      defaultMode = mode;
    },
    getRequests() {
      return [...requests];
    },
    clearRequests() {
      requests.length = 0;
    },
    async close() {
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

export function parseSseBuffer(buffer) {
  const normalized = String(buffer || '').replace(/\r\n|\r/g, '\n');
  const events = [];
  let cursor = 0;

  while (true) {
    const boundary = normalized.indexOf('\n\n', cursor);
    if (boundary === -1) break;
    const rawFrame = normalized.slice(cursor, boundary);
    cursor = boundary + 2;

    if (!rawFrame.trim()) continue;
    let eventName = 'message';
    let eventId = null;
    let retry = null;
    const dataLines = [];

    for (const line of rawFrame.split('\n')) {
      if (!line || line.startsWith(':')) continue;
      const colonIdx = line.indexOf(':');
      const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
      let value = colonIdx === -1 ? '' : line.slice(colonIdx + 1);
      if (value.startsWith(' ')) value = value.slice(1);

      if (field === 'event') eventName = value;
      else if (field === 'data') dataLines.push(value);
      else if (field === 'id') eventId = value;
      else if (field === 'retry') {
        const parsedRetry = Number(value);
        if (Number.isFinite(parsedRetry)) retry = parsedRetry;
      }
    }

    if (dataLines.length === 0) {
      continue;
    }

    const rawData = dataLines.join('\n');
    let parsedData = rawData;
    if (rawData) {
      try {
        parsedData = JSON.parse(rawData);
      } catch {
        parsedData = rawData;
      }
    }

    events.push({
      event: eventName,
      data: parsedData,
      rawData,
      id: eventId,
      retry,
    });
  }

  return {
    events,
    remainder: normalized.slice(cursor),
  };
}

export async function connectSse(url, { headers = {}, timeoutMs = 10000 } = {}) {
  const controller = new AbortController();
  const connectTimer = setTimeout(() => controller.abort(new Error('SSE connect timeout')), timeoutMs);

  let response;
  try {
    response = await fetch(url, {
      headers: {
        Accept: 'text/event-stream',
        ...headers,
      },
      signal: controller.signal,
    });
  } finally {
    clearTimeout(connectTimer);
  }

  const contentType = response.headers.get('content-type') || '';
  if (!response.ok) {
    throw new Error(`SSE connection failed with HTTP ${response.status}`);
  }
  if (!response.body) {
    throw new Error('SSE response has no readable body');
  }

  const events = [];
  const waiters = new Set();
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let closed = false;

  const notifyWaiters = (evt) => {
    for (const waiter of [...waiters]) {
      try {
        if (waiter.predicate(evt)) {
          waiters.delete(waiter);
          clearTimeout(waiter.timer);
          waiter.resolve(evt);
        }
      } catch (err) {
        waiters.delete(waiter);
        clearTimeout(waiter.timer);
        waiter.reject(err);
      }
    }
  };

  const pump = (async () => {
    try {
      while (!closed) {
        const { value, done } = await reader.read();
        if (done) {
          buffer += decoder.decode();
          if (buffer) {
            const parsed = parseSseBuffer(buffer);
            buffer = parsed.remainder;
            for (const evt of parsed.events) {
              events.push(evt);
              notifyWaiters(evt);
            }
          }
          break;
        }
        buffer += decoder.decode(value, { stream: true });
        // Hold back a single trailing '\r' in case the next chunk starts with '\n' (split CRLF)
        const holdTrailingCr = buffer.endsWith('\r') && !buffer.endsWith('\r\r');
        const chunkToParse = holdTrailingCr ? buffer.slice(0, -1) : buffer;
        const parsed = parseSseBuffer(chunkToParse);
        buffer = holdTrailingCr ? `${parsed.remainder}\r` : parsed.remainder;
        for (const evt of parsed.events) {
          events.push(evt);
          notifyWaiters(evt);
        }
      }
    } catch (err) {
      if (!closed && err?.name !== 'AbortError') {
        for (const waiter of [...waiters]) {
          waiters.delete(waiter);
          clearTimeout(waiter.timer);
          waiter.reject(err);
        }
      }
    }
  })();

  return {
    response,
    contentType,
    events,
    waitForEvent(predicate, waitTimeoutMs = 5000) {
      const existing = events.find(predicate);
      if (existing) return Promise.resolve(existing);

      return new Promise((resolve, reject) => {
        const waiter = {
          predicate,
          resolve,
          reject,
          timer: setTimeout(() => {
            waiters.delete(waiter);
            reject(new Error(`Timed out after ${waitTimeoutMs}ms waiting for SSE event`));
          }, waitTimeoutMs),
        };
        waiters.add(waiter);
      });
    },
    async close() {
      if (closed) return;
      closed = true;
      for (const waiter of [...waiters]) {
        clearTimeout(waiter.timer);
        waiters.delete(waiter);
      }
      controller.abort();
      try {
        await reader.cancel();
      } catch {
        // ignore abort cancellation error
      }
      await pump.catch(() => {});
    },
  };
}

export async function createTempGitRepo({
  name = 'sample-repo',
  files = { 'README.md': '# Sample Repo\n' },
  branch = 'main',
} = {}) {
  const baseTemp = process.env.SHADOW_E2E_TMPDIR || os.tmpdir();
  fs.mkdirSync(baseTemp, { recursive: true });
  const parent = fs.mkdtempSync(path.join(baseTemp, 'shadow-git-'));
  const dir = path.join(parent, name);
  fs.mkdirSync(dir, { recursive: true });

  await execFileAsync('git', ['init', '-b', branch], { cwd: dir });
  await execFileAsync('git', ['config', 'user.name', 'Shadow E2E'], { cwd: dir });
  await execFileAsync('git', ['config', 'user.email', 'shadow-e2e@example.com'], { cwd: dir });

  for (const [relPath, content] of Object.entries(files)) {
    const absFile = path.join(dir, relPath);
    fs.mkdirSync(path.dirname(absFile), { recursive: true });
    fs.writeFileSync(absFile, content, 'utf8');
  }

  await execFileAsync('git', ['add', '.'], { cwd: dir });
  await execFileAsync('git', ['commit', '-m', 'Initial commit'], { cwd: dir });

  return {
    dir,
    fileUrl: `file://${dir}`,
    async commitFile(relPath, content, message = 'Update file') {
      const absFile = path.join(dir, relPath);
      fs.mkdirSync(path.dirname(absFile), { recursive: true });
      fs.writeFileSync(absFile, content, 'utf8');
      await execFileAsync('git', ['add', '.'], { cwd: dir });
      await execFileAsync('git', ['commit', '-m', message], { cwd: dir });
    },
    cleanup() {
      removeDirWithRetry(parent);
    },
  };
}

export async function httpJson(url, options = {}) {
  const { method = 'GET', body, rawBody, headers = {}, timeoutMs = 8000 } = options;
  const reqHeaders = { ...headers };
  let payload;
  if (rawBody !== undefined) {
    payload = rawBody;
    if (!reqHeaders['Content-Type']) reqHeaders['Content-Type'] = 'application/json';
  } else if (body !== undefined) {
    payload = JSON.stringify(body);
    if (!reqHeaders['Content-Type']) reqHeaders['Content-Type'] = 'application/json';
  }

  const res = await fetch(url, {
    method,
    headers: reqHeaders,
    body: payload,
    signal: AbortSignal.timeout(timeoutMs),
  });

  const text = await res.text();
  let json = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }
  return { status: res.status, ok: res.ok, headers: res.headers, text, json };
}
