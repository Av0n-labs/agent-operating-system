import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_OPENJARVIS_DIR = path.resolve(__dirname, '..', 'OpenJarvis');

const ALLOWED_CLI_COMMANDS = new Set([
  'doctor',
  'telemetry',
  'eval',
  'bench',
  'workflow',
  'scan',
  'operators',
  'scheduler',
  'memory',
  'config',
  'tool',
  'skill',
  'registry',
  'channels',
  'digest',
  'status',
]);

function trimTrailingSlash(url) {
  return String(url || '').replace(/\/+$/, '');
}

function parsePortFromUrl(url, fallback = 8000) {
  try {
    const parsed = new URL(url);
    if (parsed.port) return Number(parsed.port);
    return parsed.protocol === 'https:' ? 443 : 80;
  } catch {
    return fallback;
  }
}

function buildError(message, statusCode = 502) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

/**
 * Manages the OpenJarvis Python/Rust runtime, daemon lifecycle (`jarvis serve`),
 * and full HTTP/CLI API bridge inside SHADOW OS.
 */
export class OpenJarvisBridge {
  constructor({
    rootDir = process.env.OPENJARVIS_DIR || DEFAULT_OPENJARVIS_DIR,
    baseUrl = process.env.OPENJARVIS_URL || 'http://127.0.0.1:8000',
    dataDir = path.resolve(__dirname, '..', 'data'),
    fetchImpl = (...args) => fetch(...args),
    execFileImpl = execFileAsync,
    spawnImpl = spawn,
    secretResolver = null,
    autoStart = process.env.SHADOW_OPENJARVIS_AUTOSTART !== '0',
    requestTimeoutMs = 20000,
    probeTimeoutMs = 1500,
  } = {}) {
    this.rootDir = path.resolve(rootDir);
    this.baseUrl = trimTrailingSlash(baseUrl || 'http://127.0.0.1:8000');
    this.dataDir = dataDir;
    this.fetchImpl = fetchImpl;
    this.execFileImpl = execFileImpl;
    this.spawnImpl = spawnImpl;
    this.secretResolver = secretResolver;
    this.autoStart = Boolean(autoStart);
    this.requestTimeoutMs = requestTimeoutMs;
    this.probeTimeoutMs = probeTimeoutMs;

    this.child = null;
    this.managedPid = null;
    this.startingPromise = null;
    this.daemonLogs = [];
    this.status = {
      installed: false,
      venvReady: false,
      online: false,
      managed: false,
      managedPid: null,
      starting: false,
      baseUrl: this.baseUrl,
      rootDir: this.rootDir,
      version: null,
      engine: null,
      model: null,
      agent: null,
      rustReady: false,
      memoryEntries: 0,
      speechReady: false,
      ttsReady: false,
      lastError: null,
      checkedAt: null,
    };
  }

  getVenvBin(name = 'jarvis') {
    return path.join(this.rootDir, '.venv', 'bin', name);
  }

  hasInstallation() {
    const pyproject = path.join(this.rootDir, 'pyproject.toml');
    const jarvisBin = this.getVenvBin('jarvis');
    return {
      installed: fs.existsSync(this.rootDir) && fs.existsSync(pyproject),
      venvReady: fs.existsSync(jarvisBin),
      jarvisBin,
    };
  }

  setBaseUrl(nextUrl) {
    if (typeof nextUrl === 'string' && /^https?:\/\//i.test(nextUrl.trim())) {
      this.baseUrl = trimTrailingSlash(nextUrl.trim());
      this.status.baseUrl = this.baseUrl;
    }
  }

  appendLog(line) {
    const clean = String(line || '').trim();
    if (!clean) return;
    this.daemonLogs.unshift({
      ts: new Date().toISOString(),
      line: clean.slice(0, 500),
    });
    if (this.daemonLogs.length > 80) {
      this.daemonLogs = this.daemonLogs.slice(0, 80);
    }
  }

  getPublicStatus() {
    const install = this.hasInstallation();
    return {
      ...this.status,
      installed: install.installed,
      venvReady: install.venvReady,
      managedPid: this.managedPid,
      logs: this.daemonLogs.slice(0, 25),
    };
  }

  buildChildEnv() {
    const env = { ...process.env };
    const extraPaths = [
      path.join(this.rootDir, '.venv', 'bin'),
      path.join(os.homedir(), '.local', 'bin'),
      path.join(os.homedir(), '.cargo', 'bin'),
      '/opt/homebrew/bin',
      '/usr/local/bin',
    ];
    env.PATH = `${extraPaths.join(':')}:${env.PATH || '/usr/bin:/bin'}`;
    const srcDir = path.join(this.rootDir, 'src');
    env.PYTHONPATH = env.PYTHONPATH ? `${srcDir}:${env.PYTHONPATH}` : srcDir;
    env.PYTHONUNBUFFERED = '1';
    env.JARVIS_SKIP_MODEL_PICK = '1';

    if (typeof this.secretResolver === 'function') {
      const inject = (botId, envName) => {
        if (!env[envName]) {
          const val = this.secretResolver(botId);
          if (val) env[envName] = val;
        }
      };
      inject('claude', 'ANTHROPIC_API_KEY');
      inject('gpt', 'OPENAI_API_KEY');
      inject('gemini', 'GEMINI_API_KEY');
      inject('grok', 'XAI_API_KEY');
    }
    return env;
  }

  async fetchWithTimeout(url, options = {}, timeoutMs = this.requestTimeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await this.fetchImpl(url, {
        ...options,
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  async requestJson(apiPath, { method = 'GET', body = undefined, headers = {}, timeoutMs = this.requestTimeoutMs } = {}) {
    const cleanPath = apiPath.startsWith('/') ? apiPath : `/${apiPath}`;
    const url = `${this.baseUrl}${cleanPath}`;
    const reqHeaders = { ...headers };
    let serializedBody;
    if (body !== undefined) {
      reqHeaders['Content-Type'] = 'application/json';
      serializedBody = JSON.stringify(body);
    }

    let res;
    try {
      res = await this.fetchWithTimeout(
        url,
        {
          method,
          headers: reqHeaders,
          body: serializedBody,
        },
        timeoutMs
      );
    } catch (err) {
      throw buildError(
        `OpenJarvis backend unreachable at ${this.baseUrl}: ${err.name === 'AbortError' ? 'request timed out' : err.message}`,
        503
      );
    }

    const rawText = await res.text();
    let data = {};
    if (rawText) {
      try {
        data = JSON.parse(rawText);
      } catch {
        data = { raw: rawText };
      }
    }

    if (!res.ok) {
      const detail = data?.detail || data?.error || data?.message || rawText || `HTTP ${res.status}`;
      throw buildError(typeof detail === 'string' ? detail : JSON.stringify(detail), res.status === 404 ? 404 : res.status >= 400 && res.status < 500 ? res.status : 502);
    }
    return data;
  }

  async probeStatus() {
    const install = this.hasInstallation();
    this.status.installed = install.installed;
    this.status.venvReady = install.venvReady;
    this.status.checkedAt = new Date().toISOString();

    try {
      const healthRes = await this.fetchWithTimeout(`${this.baseUrl}/health`, {}, this.probeTimeoutMs);
      if (!healthRes.ok) {
        this.status.online = false;
        this.status.lastError = `Health returned HTTP ${healthRes.status}`;
        return this.getPublicStatus();
      }

      const [infoRes, memRes, speechRes, ttsRes] = await Promise.allSettled([
        this.requestJson('/v1/info', { timeoutMs: this.probeTimeoutMs }),
        this.requestJson('/v1/memory/stats', { timeoutMs: this.probeTimeoutMs }),
        this.requestJson('/v1/speech/health', { timeoutMs: this.probeTimeoutMs }),
        this.requestJson('/v1/speech/tts/health', { timeoutMs: this.probeTimeoutMs }),
      ]);

      this.status.online = true;
      this.status.lastError = null;
      if (infoRes.status === 'fulfilled') {
        const info = infoRes.value || {};
        this.status.version = info.version || this.status.version;
        this.status.engine = info.engine || this.status.engine;
        this.status.model = info.model || this.status.model;
        this.status.agent = info.agent || this.status.agent;
      }
      if (memRes.status === 'fulfilled') {
        const mem = memRes.value || {};
        this.status.rustReady = mem.status !== 'not_configured';
        this.status.memoryEntries = Number(mem.entries || 0);
      }
      if (speechRes.status === 'fulfilled') {
        this.status.speechReady = Boolean(speechRes.value?.available);
      }
      if (ttsRes.status === 'fulfilled') {
        this.status.ttsReady = Boolean(ttsRes.value?.available);
      }
    } catch (err) {
      this.status.online = false;
      this.status.lastError = err.message;
    }
    return this.getPublicStatus();
  }

  async startDaemon({ model = null, agent = null, engine = null } = {}) {
    if (this.startingPromise) {
      return this.startingPromise;
    }

    this.startingPromise = (async () => {
      const current = await this.probeStatus();
      if (current.online) {
        return current;
      }

      const install = this.hasInstallation();
      if (!install.installed || !install.venvReady) {
        const msg = 'OpenJarvis virtual environment is not ready (.venv/bin/jarvis missing).';
        this.status.lastError = msg;
        throw buildError(msg, 503);
      }

      this.status.starting = true;
      this.status.lastError = null;
      const port = parsePortFromUrl(this.baseUrl, 8000);
      const args = ['--quiet', 'serve', '--host', '127.0.0.1', '--port', String(port)];
      if (engine) args.push('--engine', String(engine));
      if (model) args.push('--model', String(model));
      if (agent) args.push('--agent', String(agent));

      fs.mkdirSync(this.dataDir, { recursive: true });
      const logFile = path.join(this.dataDir, 'openjarvis-daemon.log');

      const child = this.spawnImpl(install.jarvisBin, args, {
        cwd: this.rootDir,
        env: this.buildChildEnv(),
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      this.child = child;
      this.managedPid = child.pid || null;
      this.status.managed = true;
      this.status.managedPid = this.managedPid;

      const handleChunk = (chunk) => {
        const text = chunk.toString('utf8');
        try {
          fs.appendFileSync(logFile, text, 'utf8');
        } catch {
          // ignore log write failure
        }
        for (const line of text.split(/\r?\n/)) {
          if (line.trim()) this.appendLog(line);
        }
      };
      child.stdout?.on('data', handleChunk);
      child.stderr?.on('data', handleChunk);

      let exitedEarly = null;
      child.once('exit', (code, signal) => {
        exitedEarly = `OpenJarvis daemon exited (code=${code}, signal=${signal || 'none'})`;
        this.appendLog(exitedEarly);
        if (this.child === child) {
          this.child = null;
          this.managedPid = null;
          this.status.managed = false;
          this.status.managedPid = null;
          this.status.online = false;
        }
      });

      const deadline = Date.now() + 20000;
      while (Date.now() < deadline) {
        if (exitedEarly) {
          this.status.starting = false;
          this.status.lastError = exitedEarly;
          throw buildError(exitedEarly, 503);
        }
        const status = await this.probeStatus();
        if (status.online) {
          this.status.starting = false;
          this.appendLog(`OpenJarvis online at ${this.baseUrl} (${status.engine || 'auto'} · ${status.model || 'default'})`);
          return status;
        }
        await new Promise((r) => setTimeout(r, 400));
      }

      this.status.starting = false;
      this.status.lastError = 'Timed out waiting for OpenJarvis daemon health check.';
      throw buildError(this.status.lastError, 503);
    })();

    try {
      return await this.startingPromise;
    } finally {
      this.startingPromise = null;
    }
  }

  async stopDaemon() {
    const child = this.child;
    this.child = null;
    this.managedPid = null;
    this.status.managed = false;
    this.status.managedPid = null;
    this.status.starting = false;

    if (!child || child.killed) {
      await this.probeStatus();
      return this.getPublicStatus();
    }

    await new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      const killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
        done();
      }, 2000);
      if (typeof killTimer.unref === 'function') killTimer.unref();

      child.once('exit', () => {
        clearTimeout(killTimer);
        done();
      });

      try {
        child.kill('SIGTERM');
      } catch {
        clearTimeout(killTimer);
        done();
      }
    });

    this.status.online = false;
    return this.getPublicStatus();
  }

  async restartDaemon(opts = {}) {
    await this.stopDaemon();
    return this.startDaemon(opts);
  }

  async ensureOnline() {
    if (this.status.online) return true;
    const status = await this.probeStatus();
    if (status.online) return true;
    if (!this.autoStart) return false;
    try {
      await this.startDaemon();
      return true;
    } catch {
      return false;
    }
  }

  // ---- Chat & Deep Research ----

  async chat({
    prompt,
    messages = null,
    model = null,
    agent = null,
    temperature = 0.3,
    maxTokens = 2048,
    systemPrompt = '',
  } = {}) {
    if (!messages && (typeof prompt !== 'string' || !prompt.trim())) {
      throw buildError('Prompt or messages are required for OpenJarvis chat.', 400);
    }
    const start = Date.now();
    const resolvedMessages = Array.isArray(messages)
      ? messages
      : [
          ...(systemPrompt ? [{ role: 'system', content: systemPrompt }] : []),
          { role: 'user', content: prompt.trim() },
        ];

    const payload = {
      model: model || this.status.model || 'qwen3:0.6b',
      messages: resolvedMessages,
      temperature: Number.isFinite(Number(temperature)) ? Number(temperature) : 0.3,
      max_tokens: Number.isFinite(Number(maxTokens)) ? Number(maxTokens) : 2048,
      stream: false,
    };
    if (agent) payload.agent = agent;

    const data = await this.requestJson('/v1/chat/completions', {
      method: 'POST',
      body: payload,
      timeoutMs: 90000,
    });
    const choice = data?.choices?.[0];
    const output = choice?.message?.content?.trim() || data?.content?.trim() || '';
    const tokensDelta = Number(data?.usage?.total_tokens) || Math.max(24, Math.ceil((String(prompt || '').length + output.length) / 4));

    return {
      botId: 'openjarvis',
      model: data?.model || payload.model,
      agent: agent || this.status.agent || 'simple',
      output: output || '[OpenJarvis] Completed with empty output.',
      transport: 'openjarvis-http',
      isLocal: true,
      latencyMs: Math.max(1, Date.now() - start),
      tokensDelta,
      usage: data?.usage || null,
      telemetry: data?.telemetry || null,
      traceId: data?.trace_id || null,
      ts: new Date().toISOString(),
    };
  }

  async deepResearch({ query, sources = null, maxTurns = null } = {}) {
    if (typeof query !== 'string' || !query.trim()) {
      throw buildError('Research query is required.', 400);
    }
    const body = { query: query.trim() };
    if (Array.isArray(sources) && sources.length > 0) body.sources = sources;
    if (Number.isFinite(Number(maxTurns))) body.max_turns = Number(maxTurns);
    return this.requestJson('/research', {
      method: 'POST',
      body,
      timeoutMs: 120000,
    });
  }

  // ---- Models, Telemetry, Energy, Savings & Budget ----

  async getModels() {
    const [modelsRes, recRes] = await Promise.allSettled([
      this.requestJson('/v1/models'),
      this.requestJson('/v1/recommended-model'),
    ]);
    const offline = modelsRes.status === 'rejected' && recRes.status === 'rejected';
    return {
      offline,
      models: modelsRes.status === 'fulfilled' ? (modelsRes.value?.data || []) : [],
      recommended: recRes.status === 'fulfilled' ? recRes.value : null,
    };
  }

  async pullModel(model) {
    if (typeof model !== 'string' || !model.trim()) {
      throw buildError('Model name is required.', 400);
    }
    return this.requestJson('/v1/models/pull', {
      method: 'POST',
      body: { model: model.trim() },
      timeoutMs: 180000,
    });
  }

  async deleteModel(model) {
    if (typeof model !== 'string' || !model.trim()) {
      throw buildError('Model name is required.', 400);
    }
    return this.requestJson(`/v1/models/${encodeURIComponent(model.trim())}`, {
      method: 'DELETE',
    });
  }

  async getTelemetry() {
    const [statsRes, energyRes, savingsRes, budgetRes] = await Promise.allSettled([
      this.requestJson('/v1/telemetry/stats'),
      this.requestJson('/v1/telemetry/energy'),
      this.requestJson('/v1/savings'),
      this.requestJson('/v1/budget'),
    ]);
    return {
      stats: statsRes.status === 'fulfilled' ? statsRes.value : null,
      energy: energyRes.status === 'fulfilled' ? energyRes.value : null,
      savings: savingsRes.status === 'fulfilled' ? savingsRes.value : null,
      budget: budgetRes.status === 'fulfilled' ? budgetRes.value : null,
    };
  }

  async resetTelemetry() {
    return this.requestJson('/v1/telemetry/reset', { method: 'POST', body: {} });
  }

  async updateBudget({ maxTokensPerDay = null, maxRequestsPerHour = null } = {}) {
    return this.requestJson('/v1/budget/limits', {
      method: 'PUT',
      body: {
        max_tokens_per_day: maxTokensPerDay,
        max_requests_per_hour: maxRequestsPerHour,
      },
    });
  }

  // ---- Memory & Knowledge Ingestion ----

  async getMemoryOverview() {
    const [statsRes, cfgRes] = await Promise.allSettled([
      this.requestJson('/v1/memory/stats'),
      this.requestJson('/v1/memory/config'),
    ]);
    return {
      offline: statsRes.status === 'rejected' && cfgRes.status === 'rejected',
      stats: statsRes.status === 'fulfilled' ? statsRes.value : { entries: 0, backend: 'sqlite' },
      config: cfgRes.status === 'fulfilled' ? cfgRes.value : { available: false, backend_type: 'sqlite' },
    };
  }

  async storeMemory({ content, metadata = {} } = {}) {
    if (typeof content !== 'string' || !content.trim()) {
      throw buildError('Memory content is required.', 400);
    }
    const res = await this.requestJson('/v1/memory/store', {
      method: 'POST',
      body: { content: content.trim(), metadata },
    });
    await this.probeStatus().catch(() => {});
    return res;
  }

  async searchMemory({ query, topK = 6 } = {}) {
    if (typeof query !== 'string' || !query.trim()) {
      throw buildError('Search query is required.', 400);
    }
    return this.requestJson('/v1/memory/search', {
      method: 'POST',
      body: { query: query.trim(), top_k: Number(topK) || 6 },
    });
  }

  async indexMemory({ targetPath } = {}) {
    if (typeof targetPath !== 'string' || !targetPath.trim()) {
      throw buildError('Path to index is required.', 400);
    }
    const res = await this.requestJson('/v1/memory/index', {
      method: 'POST',
      body: { path: targetPath.trim() },
      timeoutMs: 90000,
    });
    await this.probeStatus().catch(() => {});
    return res;
  }

  async ingestText({ text, source = 'shadow-os' } = {}) {
    if (typeof text !== 'string' || !text.trim()) {
      throw buildError('Text content is required for ingestion.', 400);
    }
    return this.requestJson('/ingest', {
      method: 'POST',
      body: { text: text.trim(), source },
      timeoutMs: 60000,
    });
  }

  // ---- Managed Agents, Templates, Tasks & Messaging ----

  async listManagedAgents() {
    const [agentsRes, templatesRes, registryRes] = await Promise.allSettled([
      this.requestJson('/v1/managed-agents'),
      this.requestJson('/v1/templates'),
      this.requestJson('/v1/agents'),
    ]);
    return {
      agents: agentsRes.status === 'fulfilled' ? (agentsRes.value?.agents || []) : [],
      templates: templatesRes.status === 'fulfilled' ? (templatesRes.value?.templates || []) : [],
      registeredTypes: registryRes.status === 'fulfilled' ? (registryRes.value?.registered || []) : [],
    };
  }

  async createManagedAgent({ name, agentType = 'simple', templateId = null, config = {} } = {}) {
    if (templateId) {
      return this.requestJson(`/v1/templates/${encodeURIComponent(templateId)}/instantiate`, {
        method: 'POST',
        body: { name: name || undefined, config },
      });
    }
    if (typeof name !== 'string' || !name.trim()) {
      throw buildError('Agent name is required.', 400);
    }
    return this.requestJson('/v1/managed-agents', {
      method: 'POST',
      body: {
        name: name.trim(),
        agent_type: agentType,
        config,
      },
    });
  }

  async controlManagedAgent(agentId, action) {
    if (!agentId) throw buildError('Agent ID is required.', 400);
    if (!['run', 'pause', 'resume', 'recover'].includes(action)) {
      throw buildError(`Unsupported agent action: ${action}`, 400);
    }
    return this.requestJson(`/v1/managed-agents/${encodeURIComponent(agentId)}/${action}`, {
      method: 'POST',
      body: {},
      timeoutMs: 90000,
    });
  }

  async deleteManagedAgent(agentId) {
    if (!agentId) throw buildError('Agent ID is required.', 400);
    return this.requestJson(`/v1/managed-agents/${encodeURIComponent(agentId)}`, {
      method: 'DELETE',
    });
  }

  async getManagedAgentState(agentId) {
    if (!agentId) throw buildError('Agent ID is required.', 400);
    return this.requestJson(`/v1/managed-agents/${encodeURIComponent(agentId)}/state`);
  }

  async createManagedAgentTask(agentId, description) {
    if (!agentId || !description || !String(description).trim()) {
      throw buildError('Agent ID and task description are required.', 400);
    }
    return this.requestJson(`/v1/managed-agents/${encodeURIComponent(agentId)}/tasks`, {
      method: 'POST',
      body: { description: String(description).trim() },
    });
  }

  async messageManagedAgent(agentId, content, mode = 'immediate') {
    if (!agentId || !content || !String(content).trim()) {
      throw buildError('Agent ID and message content are required.', 400);
    }
    return this.requestJson(`/v1/managed-agents/${encodeURIComponent(agentId)}/messages`, {
      method: 'POST',
      body: { content: String(content).trim(), mode, stream: false },
      timeoutMs: 90000,
    });
  }

  // ---- Traces, Feedback, Learning & Optimization ----

  async listTraces(limit = 25) {
    try {
      return await this.requestJson(`/v1/traces?limit=${encodeURIComponent(String(limit))}`);
    } catch {
      return { offline: true, traces: [] };
    }
  }

  async getTrace(traceId) {
    if (!traceId) throw buildError('Trace ID is required.', 400);
    return this.requestJson(`/v1/traces/${encodeURIComponent(traceId)}`);
  }

  async submitFeedback({ traceId, score, source = 'shadow-os' } = {}) {
    if (!traceId || !Number.isFinite(Number(score))) {
      throw buildError('traceId and numeric score are required.', 400);
    }
    return this.requestJson('/v1/feedback', {
      method: 'POST',
      body: { trace_id: traceId, score: Number(score), source },
    });
  }

  async getLearningAndOptimize() {
    const [statsRes, policyRes, feedbackRes, optRes] = await Promise.allSettled([
      this.requestJson('/v1/learning/stats'),
      this.requestJson('/v1/learning/policy'),
      this.requestJson('/v1/feedback/stats'),
      this.requestJson('/v1/optimize/runs'),
    ]);
    return {
      learningStats: statsRes.status === 'fulfilled' ? statsRes.value : null,
      policy: policyRes.status === 'fulfilled' ? policyRes.value : null,
      feedbackStats: feedbackRes.status === 'fulfilled' ? feedbackRes.value : null,
      optimizeRuns: optRes.status === 'fulfilled' ? (optRes.value?.runs || optRes.value || []) : [],
    };
  }

  async startOptimizeRun({ benchmark, maxTrials = 10, optimizerModel = null, maxSamples = 25 } = {}) {
    if (!benchmark || !String(benchmark).trim()) {
      throw buildError('Benchmark name is required.', 400);
    }
    return this.requestJson('/v1/optimize/runs', {
      method: 'POST',
      body: {
        benchmark: String(benchmark).trim(),
        max_trials: Number(maxTrials) || 10,
        optimizer_model: optimizerModel || this.status.model || 'qwen3:0.6b',
        max_samples: Number(maxSamples) || 25,
      },
      timeoutMs: 60000,
    });
  }

  // ---- Tools, Skills, Connectors, Channels, Digest ----

  async getCapabilitiesCatalog() {
    const [toolsRes, skillsRes, connectorsRes, channelsRes, chanStatusRes] = await Promise.allSettled([
      this.requestJson('/v1/tools'),
      this.requestJson('/v1/skills'),
      this.requestJson('/v1/connectors'),
      this.requestJson('/v1/channels'),
      this.requestJson('/v1/channels/status'),
    ]);
    return {
      tools: toolsRes.status === 'fulfilled' ? (toolsRes.value?.tools || toolsRes.value || []) : [],
      skills: skillsRes.status === 'fulfilled' ? (skillsRes.value?.skills || []) : [],
      connectors: connectorsRes.status === 'fulfilled' ? (connectorsRes.value?.connectors || connectorsRes.value || []) : [],
      channels: channelsRes.status === 'fulfilled' ? (channelsRes.value?.channels || channelsRes.value || []) : [],
      channelStatus: chanStatusRes.status === 'fulfilled' ? chanStatusRes.value : null,
    };
  }

  async connectorAction(connectorId, action, config = {}) {
    if (!connectorId) throw buildError('Connector ID is required.', 400);
    if (!['connect', 'disconnect', 'sync'].includes(action)) {
      throw buildError(`Unsupported connector action: ${action}`, 400);
    }
    return this.requestJson(`/v1/connectors/${encodeURIComponent(connectorId)}/${action}`, {
      method: 'POST',
      body: config,
      timeoutMs: 60000,
    });
  }

  async sendChannelMessage({ channel, recipient, message } = {}) {
    if (!channel || !message) {
      throw buildError('Channel and message are required.', 400);
    }
    return this.requestJson('/v1/channels/send', {
      method: 'POST',
      body: { channel, recipient: recipient || '', message },
    });
  }

  async getDigest() {
    const [curRes, histRes] = await Promise.allSettled([
      this.requestJson('/v1/digest'),
      this.requestJson('/v1/digest/history'),
    ]);
    return {
      current: curRes.status === 'fulfilled' ? curRes.value : null,
      history: histRes.status === 'fulfilled' ? histRes.value : null,
    };
  }

  async generateDigest() {
    return this.requestJson('/v1/digest/generate', {
      method: 'POST',
      body: {},
      timeoutMs: 90000,
    });
  }

  // ---- Security & Approvals ----

  async getSecurityAndApprovals() {
    const [scanRes, approvalsRes] = await Promise.allSettled([
      this.requestJson('/v1/security/scan'),
      this.requestJson('/v1/approvals/pending'),
    ]);
    return {
      scan: scanRes.status === 'fulfilled' ? scanRes.value : null,
      approvals: approvalsRes.status === 'fulfilled' ? (approvalsRes.value?.pending || approvalsRes.value || []) : [],
    };
  }

  async decideApproval(actionId, decision = 'approve') {
    if (!actionId) throw buildError('Action ID is required.', 400);
    const verb = decision === 'deny' ? 'deny' : 'approve';
    return this.requestJson(`/v1/approvals/${encodeURIComponent(actionId)}/${verb}`, {
      method: 'POST',
      body: {},
    });
  }

  // ---- Speech (faster-whisper STT & Kokoro/OpenJarvis TTS) ----

  async getSpeechHealth() {
    const [sttRes, ttsRes] = await Promise.allSettled([
      this.requestJson('/v1/speech/health'),
      this.requestJson('/v1/speech/tts/health'),
    ]);
    return {
      stt: sttRes.status === 'fulfilled' ? sttRes.value : { available: false },
      tts: ttsRes.status === 'fulfilled' ? ttsRes.value : { available: false },
    };
  }

  async synthesizeSpeech({ text, voiceId = null, speed = null } = {}) {
    if (typeof text !== 'string' || !text.trim()) {
      throw buildError('Text is required for speech synthesis.', 400);
    }
    const body = { text: text.trim().slice(0, 2000) };
    if (voiceId) body.voice_id = voiceId;
    if (Number.isFinite(Number(speed))) body.speed = Number(speed);

    let res;
    try {
      res = await this.fetchWithTimeout(
        `${this.baseUrl}/v1/speech/synthesize`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        },
        30000
      );
    } catch (err) {
      throw buildError(`OpenJarvis speech synthesis unreachable: ${err.message}`, 503);
    }
    if (!res.ok) {
      const detail = await res.text().catch(() => `HTTP ${res.status}`);
      throw buildError(detail || `OpenJarvis TTS failed (${res.status})`, 502);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    return {
      mimeType: res.headers?.get?.('content-type') || 'audio/wav',
      audioBase64: buf.toString('base64'),
      engine: 'openjarvis-tts',
    };
  }

  async transcribeAudio({ audioBase64, filename = 'recording.webm', mimeType = 'audio/webm', language = null, hotwords = null } = {}) {
    if (typeof audioBase64 !== 'string' || !audioBase64.trim()) {
      throw buildError('audioBase64 is required for transcription.', 400);
    }
    const cleanB64 = audioBase64.replace(/^data:[^;]+;base64,/, '');
    const buffer = Buffer.from(cleanB64, 'base64');
    const formData = new FormData();
    formData.append('file', new Blob([buffer], { type: mimeType }), filename);
    if (language) formData.append('language', language);
    if (hotwords) formData.append('hotwords', hotwords);

    let res;
    try {
      res = await this.fetchWithTimeout(
        `${this.baseUrl}/v1/speech/transcribe`,
        {
          method: 'POST',
          body: formData,
        },
        45000
      );
    } catch (err) {
      throw buildError(`OpenJarvis speech transcription unreachable: ${err.message}`, 503);
    }
    const raw = await res.text();
    let parsed = {};
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = { raw };
    }
    if (!res.ok) {
      throw buildError(parsed?.detail || raw || `Transcription failed (${res.status})`, 502);
    }
    return parsed;
  }

  // ---- Safe CLI Runner (doctor, eval, bench, workflow, scan, etc.) ----

  async runCli(args = []) {
    // Validate untrusted input against the allowlist before touching the filesystem,
    // so disallowed commands are always rejected with 400 regardless of install state.
    if (!Array.isArray(args) || args.length === 0 || typeof args[0] !== 'string') {
      throw buildError('CLI command array is required (e.g. ["doctor", "--json"]).', 400);
    }
    const sub = args[0].trim();
    if (!ALLOWED_CLI_COMMANDS.has(sub)) {
      throw buildError(`Disallowed OpenJarvis CLI subcommand "${sub}".`, 400);
    }
    const install = this.hasInstallation();
    if (!install.venvReady) {
      throw buildError('OpenJarvis CLI (.venv/bin/jarvis) is not installed.', 503);
    }
    const cleanArgs = ['--quiet', ...args.map((a) => String(a))];
    const start = Date.now();
    try {
      const { stdout, stderr } = await this.execFileImpl(install.jarvisBin, cleanArgs, {
        cwd: this.rootDir,
        env: this.buildChildEnv(),
        timeout: 60000,
        maxBuffer: 2 * 1024 * 1024,
      });
      return {
        ok: true,
        command: `jarvis ${args.join(' ')}`,
        latencyMs: Date.now() - start,
        stdout: String(stdout || '').trim(),
        stderr: String(stderr || '').trim(),
      };
    } catch (err) {
      return {
        ok: false,
        command: `jarvis ${args.join(' ')}`,
        latencyMs: Date.now() - start,
        stdout: String(err.stdout || '').trim(),
        stderr: String(err.stderr || err.message || '').trim(),
      };
    }
  }
}
