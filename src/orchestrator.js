import crypto from 'node:crypto';
import os from 'node:os';
import { RateLimitError } from './agents.js';
import { createDefaultCapabilities, routeWithJ, sanitizeCapabilities } from './capabilities.js';
import { readObsidianNote, saveObsidianNote, scanObsidianVault } from './obsidian.js';
import { OpenJarvisBridge } from './openjarvis.js';
import { analyzeDag, executeDag } from './engine/dag.js';
import { BanditRouter, estimateResponseConfidence } from './engine/router.js';
import { ResilienceManager } from './engine/resilience.js';
import { ContentAddressableCache, packContextBudget } from './engine/context.js';
import { ExecutionLedger } from './engine/ledger.js';

const VALID_EXECUTION_MODES = new Set(['auto', 'live-api', 'live-cli', 'local-app', 'standby']);
const MAX_COOLDOWN_MS = 24 * 60 * 60 * 1000;

function validateCooldownMs(rawValue, fallbackMs = 8000) {
  if (rawValue === undefined || rawValue === null) {
    return Math.min(Math.max(200, Math.round(Number(fallbackMs) || 8000)), MAX_COOLDOWN_MS);
  }
  if (typeof rawValue !== 'number' && typeof rawValue !== 'string') {
    throw Object.assign(new Error('Cooldown duration must be a positive finite number.'), { statusCode: 400 });
  }
  if (typeof rawValue === 'string' && rawValue.trim() === '') {
    throw Object.assign(new Error('Cooldown duration must be a positive finite number.'), { statusCode: 400 });
  }
  const ms = Number(rawValue);
  if (!Number.isFinite(ms) || ms <= 0 || ms > MAX_COOLDOWN_MS) {
    throw Object.assign(
      new Error(`Cooldown duration must be a positive finite number up to ${MAX_COOLDOWN_MS}ms.`),
      { statusCode: 400 }
    );
  }
  return Math.max(200, Math.round(ms));
}

/**
 * Coordinates 4-bot control plane operations (Claude, Muse, GPT, Grok),
 * multi-step orchestrated runs, atomic disk checkpoints, automatic 429 recovery,
 * live SSE broadcasting, multi-repo synchronization, and SHADOW app launching.
 */
export class Orchestrator {
  constructor({
    store,
    agentManager,
    repoManager,
    appLauncher,
    openJarvisBridge = null,
    enableOpenJarvisDaemon = process.env.SHADOW_OPENJARVIS_AUTOSTART !== '0',
    host = '127.0.0.1',
    port = 3000,
  }) {
    this.store = store;
    this.agentManager = agentManager;
    this.repoManager = repoManager;
    this.appLauncher = appLauncher;
    this.host = host;
    this.port = port;
    this.state = this.store.loadState();
    this.state.bots = this.state.bots || this.state.agents || [];
    this.state.agents = this.state.bots;
    this.state.commandQueue = Array.isArray(this.state.commandQueue) ? this.state.commandQueue : [];
    const caps = this.store.sanitizeCapabilitiesState(this.state.capabilities);
    this.openJarvis =
      openJarvisBridge ||
      new OpenJarvisBridge({
        dataDir: this.store.dataDir,
        baseUrl: caps.openjarvis?.endpoint || process.env.OPENJARVIS_URL || 'http://127.0.0.1:8000',
        fetchImpl: this.agentManager.fetchImpl,
        secretResolver: (id) => this.store.getSecretApiKey(id),
        autoStart: Boolean(enableOpenJarvisDaemon && caps.openjarvis?.enabled !== false && caps.openjarvis?.autoStartDaemon !== false),
      });
    if (!this.agentManager.openJarvisBridge) {
      this.agentManager.openJarvisBridge = this.openJarvis;
    }
    this.clients = new Set();
    this.resumeTimers = new Map();
    this.botResumeTimers = new Map();
    this.inFlightBotPrompts = new Map();
    this.activeExecutions = new Map();
    this.runExecTokens = new Map();
    this.latestResume = new Map();
    this.countdownInterval = null;
    this.pingInterval = null;
    this.banditRouter = new BanditRouter(this.state.engine?.bandit || null);
    this.resilience = new ResilienceManager();
    this.promptCache = new ContentAddressableCache({ maxEntries: 256, ttlMs: 5 * 60 * 1000 });
    this.ledger = new ExecutionLedger({
      maxEntries: 500,
      initialEntries: this.state.engine?.ledgerEntries || null,
    });
    this.lastDagAnalysis = this.state.engine?.lastDagAnalysis || null;
  }

  setServerAddress({ host, port }) {
    if (host) this.host = host;
    if (port !== undefined && port !== null) this.port = port;
  }

  async init() {
    await this.agentManager.probeRuntime(this.state.bots, this.state.capabilities, this.state.antigravity);
    // Refresh repository scans on disk
    const refreshedRepos = [];
    for (const repo of this.state.repos) {
      refreshedRepos.push(await this.repoManager.refreshRepo(repo));
    }
    this.state.repos = refreshedRepos;
    await this.recoverBotsOnStartup();
    this.persist({ skipRunCheckpoints: true });
    await this.recoverRunsOnStartup();
    this.startCountdownTicker();
    this.startPingTicker();

    // Auto-start OpenJarvis in background so SHADOW OS HTTP server boots instantaneously
    if (this.openJarvis?.autoStart && this.getCapabilities().openjarvis?.autoStartDaemon !== false) {
      this.openJarvis
        .ensureOnline()
        .then(async (online) => {
          if (online) {
            await this.agentManager.probeRuntime(this.state.bots, this.state.capabilities, this.state.antigravity);
            this.appendStreamLog('SUCCESS', 'OpenJarvis', `OpenJarvis core online (${this.openJarvis.status.model || 'ready'})`);
            this.persist({ skipRunCheckpoints: true });
          }
        })
        .catch(() => {
          // Non-fatal if OpenJarvis daemon cannot start on boot
        });
    }
  }

  async recoverBotsOnStartup() {
    for (const bot of this.state.bots) {
      if (bot.status === 'running') {
        bot.status = bot.runtimeDetected ? 'online' : 'idle';
        bot.currentTask = '';
      } else if (bot.status === 'rate_limited') {
        if (bot.rateLimitUntil) {
          const remainingMs = new Date(bot.rateLimitUntil).getTime() - Date.now();
          if (remainingMs > 0) {
            this.scheduleBotAutoResume(bot.id, remainingMs);
            continue;
          }
        }
        bot.rateLimitUntil = null;
        if (bot.rateLimit) bot.rateLimit.resetAt = null;
        bot.currentTask = '';
        bot.status = bot.runtimeDetected ? 'online' : 'idle';
      }
    }
  }

  startCountdownTicker() {
    if (this.countdownInterval) return;
    this.countdownInterval = setInterval(() => {
      const hasWaitingRun = this.state.runs.some((r) => r.status === 'waiting_for_limit');
      const hasRateLimitedBot = this.state.bots.some((b) => b.status === 'rate_limited');
      if (this.clients.size > 0 || hasWaitingRun || hasRateLimitedBot) {
        this.broadcast('tick', {
          now: Date.now(),
          uptimeSec: Math.round(process.uptime()),
          runs: this.state.runs,
          bots: this.getSanitizedBots(),
        });
      }
    }, 1000);
    if (typeof this.countdownInterval.unref === 'function') {
      this.countdownInterval.unref();
    }
  }

  startPingTicker() {
    if (this.pingInterval) return;
    this.pingInterval = setInterval(() => {
      if (this.clients.size > 0) {
        this.broadcast('ping', {
          ts: new Date().toISOString(),
          sseClients: this.clients.size,
        });
      }
    }, 15000);
    if (typeof this.pingInterval.unref === 'function') {
      this.pingInterval.unref();
    }
  }

  shutdown() {
    for (const timer of this.resumeTimers.values()) {
      clearTimeout(timer);
    }
    this.resumeTimers.clear();
    for (const timer of this.botResumeTimers.values()) {
      clearTimeout(timer);
    }
    this.botResumeTimers.clear();
    if (this.countdownInterval) {
      clearInterval(this.countdownInterval);
      this.countdownInterval = null;
    }
    if (this.pingInterval) {
      clearInterval(this.pingInterval);
      this.pingInterval = null;
    }
    for (const res of this.clients) {
      try {
        res.end();
      } catch {
        // Ignore closed socket
      }
    }
    this.clients.clear();
    if (this.openJarvis) {
      void this.openJarvis.stopDaemon().catch(() => {});
    }
  }

  subscribe(res) {
    this.clients.add(res);
    this.sendSse(res, 'state', this.getPublicState());
    res.on('close', () => {
      this.clients.delete(res);
    });
  }

  sendSse(res, event, data) {
    try {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    } catch {
      this.clients.delete(res);
    }
  }

  broadcast(event, data) {
    for (const res of this.clients) {
      this.sendSse(res, event, data);
    }
  }

  emitBotEvent(type, bot, extra = {}) {
    this.broadcast('bot_event', {
      type,
      ts: new Date().toISOString(),
      bot: bot ? this.sanitizeBot(bot) : null,
      ...extra,
    });
  }

  persist(options = {}) {
    this.state.engine = {
      bandit: this.banditRouter ? this.banditRouter.getSnapshot() : null,
      ledgerEntries: this.ledger ? this.ledger.entries.slice(-120) : [],
      lastDagAnalysis: this.lastDagAnalysis || null,
    };
    this.state = this.store.saveState(this.state, options);
    this.state.bots = this.state.bots || this.state.agents || [];
    this.state.agents = this.state.bots;
    this.broadcast('state', this.getPublicState());
  }

  sanitizeBot(bot) {
    if (bot?.id === 'antigravity') {
      return this.store.sanitizeAntigravity(bot);
    }
    return this.store.sanitizeBot(bot);
  }

  getSanitizedBots() {
    return this.state.bots.map((b) => this.sanitizeBot(b));
  }

  getPublicState() {
    return this.store.getPublicState(this.state, {
      system: {
        osName: 'SHADOW OS',
        host: this.host,
        port: this.port,
        hostname: os.hostname(),
        platform: process.platform,
        nodeVersion: process.version,
        uptimeSec: Math.round(process.uptime()),
        sseClients: this.clients.size,
      },
      runtimeInfo: this.agentManager.runtimeInfo,
      openjarvis: this.openJarvis ? this.openJarvis.getPublicStatus() : null,
      engine: this.getEngineTelemetry(),
      persistencePath: this.store.stateFile,
    });
  }

  getEngineTelemetry() {
    return {
      router: this.banditRouter ? this.banditRouter.getSnapshot() : null,
      resilience: this.resilience ? this.resilience.getTelemetry() : {},
      cache: this.promptCache ? this.promptCache.getStats() : null,
      ledger: this.ledger ? this.ledger.getSummary() : null,
      dag: this.lastDagAnalysis || null,
    };
  }

  getAgent(agentId) {
    if (agentId === 'antigravity') {
      return this.state.antigravity || null;
    }
    return this.state.bots.find((a) => a.id === agentId) || null;
  }

  getBot(botId) {
    return this.getAgent(botId);
  }

  getRun(runId) {
    return this.state.runs.find((r) => r.id === runId) || null;
  }

  appendAgentLog(agentId, level, message) {
    const agent = this.getAgent(agentId);
    if (!agent) return;
    agent.logs = agent.logs || [];
    agent.logs.unshift({
      ts: new Date().toISOString(),
      level,
      message,
    });
    if (agent.logs.length > 40) {
      agent.logs = agent.logs.slice(0, 40);
    }
  }

  recordCommandQueue(entry) {
    this.state.commandQueue = Array.isArray(this.state.commandQueue) ? this.state.commandQueue : [];
    this.state.commandQueue.unshift({
      id: `cmd-${crypto.randomUUID().slice(0, 8)}`,
      ts: new Date().toISOString(),
      ...entry,
    });
    if (this.state.commandQueue.length > 50) {
      this.state.commandQueue = this.state.commandQueue.slice(0, 50);
    }
  }

  appendRunFeed(run, speaker, text, kind = 'info') {
    run.mediatorFeed = run.mediatorFeed || [];
    run.mediatorFeed.push({
      ts: new Date().toISOString(),
      speaker,
      text,
      kind,
    });
  }

  /**
   * Restore any runs that were waiting for a rate limit or mid-execution when the server restarted.
   */
  async recoverRunsOnStartup() {
    for (const run of this.state.runs) {
      if (run.status === 'waiting_for_limit' && run.rateLimit) {
        const remainingMs = new Date(run.rateLimit.resumeAt).getTime() - Date.now();
        this.appendRunFeed(
          run,
          'Muse Mediator',
          'Restored saved progress from disk after restart. Automatic resume timer is active.',
          'recovery'
        );
        if (remainingMs <= 0) {
          this.scheduleAutoResume(run.id, 150);
        } else {
          this.scheduleAutoResume(run.id, remainingMs);
        }
      } else if (run.status === 'planning' || run.status === 'building') {
        run.status = 'paused';
        this.appendRunFeed(
          run,
          'Muse Mediator',
          `Recovered interrupted run at step ${run.currentStepIndex + 1} of ${run.steps.length} from disk checkpoint.`,
          'recovery'
        );
      }
    }
    this.persist();
  }

  // --- SHADOW OS 4-Bot Control Plane ---

  enterBotRateLimit(bot, rateLimitErr) {
    const rawRetry = Number(rateLimitErr.retryAfterMs);
    const fallback = Number(bot.defaultCooldownMs) || 12000;
    const retryAfterMs = Math.min(
      Math.max(200, Math.round(Number.isFinite(rawRetry) && rawRetry > 0 ? rawRetry : fallback)),
      MAX_COOLDOWN_MS
    );
    const resumeAt = new Date(Date.now() + retryAfterMs).toISOString();

    bot.status = 'rate_limited';
    bot.currentTask = `Rate-limited (${Math.ceil(retryAfterMs / 1000)}s)`;
    bot.rateLimitUntil = resumeAt;
    bot.rateLimit = bot.rateLimit || {};
    bot.rateLimit.resetAt = resumeAt;
    bot.metrics = bot.metrics || {};
    bot.metrics.errorCount = (bot.metrics.errorCount || 0) + 1;

    this.appendAgentLog(bot.id, 'warn', `Rate limited: ${rateLimitErr.reason}. Auto-resume at ${resumeAt}`);
    this.resilience?.recordFailure(bot.id, { forceOpen: true, cooldownMs: retryAfterMs });
    this.ledger?.append('rate_limit_trip', {
      botId: bot.id,
      retryAfterMs,
      reason: rateLimitErr.reason,
    });
    this.emitBotEvent('rate_limited', bot, { retryAfterMs, resumeAt });
    this.scheduleBotAutoResume(bot.id, retryAfterMs);
  }

  scheduleBotAutoResume(botId, delayMs) {
    if (this.botResumeTimers.has(botId)) {
      clearTimeout(this.botResumeTimers.get(botId));
    }
    const timer = setTimeout(() => {
      this.botResumeTimers.delete(botId);
      const bot = this.getBot(botId);
      if (!bot) return;
      if (bot.status === 'rate_limited') {
        bot.rateLimitUntil = null;
        bot.currentTask = '';
        bot.status = bot.runtimeDetected ? 'online' : 'idle';
        if (bot.rateLimit) {
          bot.rateLimit.resetAt = null;
        }
        if ((bot.metrics?.requestsRemaining ?? 0) <= 0) {
          bot.metrics.requestsRemaining = bot.metrics.requestsLimit || 1000;
        }
        this.appendAgentLog(bot.id, 'info', 'Rate-limit cooldown elapsed; bot auto-resumed.');
        this.resilience?.reset(bot.id);
        this.ledger?.append('rate_limit_recovered', { botId: bot.id });
        this.emitBotEvent('resumed', bot);
        this.persist({ skipRunCheckpoints: true });
      }
    }, Math.max(50, delayMs));
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
    this.botResumeTimers.set(botId, timer);
  }

  async promptBot(botId, { prompt, mode = null, systemPrompt = null } = {}) {
    if (typeof prompt !== 'string' || !prompt.trim()) {
      throw Object.assign(new Error('Prompt must be a non-empty string.'), { statusCode: 400 });
    }
    const cleanPrompt = prompt.trim();
    if (mode !== null && mode !== undefined && typeof mode !== 'string') {
      throw Object.assign(new Error('Execution mode must be a string.'), { statusCode: 400 });
    }
    if (systemPrompt !== null && systemPrompt !== undefined && typeof systemPrompt !== 'string') {
      throw Object.assign(new Error('systemPrompt must be a string.'), { statusCode: 400 });
    }

    let bot = this.getBot(botId);
    if (!bot) {
      throw Object.assign(new Error(`Bot "${botId}" not found.`), { statusCode: 404 });
    }

    if (bot.status === 'standby') {
      throw Object.assign(
        new Error(`Bot "${bot.name}" is paused (standby). Resume it before dispatching prompts.`),
        { statusCode: 400 }
      );
    }

    if (bot.status === 'rate_limited') {
      const remaining = bot.rateLimitUntil ? new Date(bot.rateLimitUntil).getTime() - Date.now() : 0;
      if (remaining > 0) {
        throw new RateLimitError({
          agentId: bot.id,
          retryAfterMs: remaining,
          reason: `${bot.name} is rate-limited. Resumes automatically in ${Math.ceil(remaining / 1000)}s.`,
        });
      }
      bot.rateLimitUntil = null;
      if (bot.rateLimit) bot.rateLimit.resetAt = null;
      bot.status = bot.runtimeDetected ? 'online' : 'idle';
    }

    const nextInFlight = (this.inFlightBotPrompts.get(botId) || 0) + 1;
    this.inFlightBotPrompts.set(botId, nextInFlight);
    let released = false;
    const releaseInFlight = () => {
      if (released) return 0;
      released = true;
      const current = this.inFlightBotPrompts.get(botId) || 0;
      const remaining = Math.max(0, current - 1);
      if (remaining === 0) {
        this.inFlightBotPrompts.delete(botId);
      } else {
        this.inFlightBotPrompts.set(botId, remaining);
      }
      return remaining;
    };

    try {
      bot.status = 'running';
      bot.currentTask = cleanPrompt.slice(0, 80);
      bot.lastHeartbeat = new Date().toISOString();
      this.emitBotEvent('prompt_started', bot, { prompt: cleanPrompt });
      this.persist({ skipRunCheckpoints: true });

      bot = this.getBot(botId);
      const result =
        botId === 'antigravity'
          ? await this.agentManager.dispatchAntigravity({
              antigravity: bot,
              prompt: cleanPrompt,
              systemPrompt,
            })
          : await this.agentManager.dispatchPrompt({
              bot,
              prompt: cleanPrompt,
              mode,
              systemPrompt,
            });

      bot = this.getBot(botId);
      const remainingInFlight = releaseInFlight();
      if (bot) {
        if (remainingInFlight === 0 && bot.status !== 'rate_limited' && bot.status !== 'standby') {
          bot.status = bot.runtimeDetected ? 'online' : 'idle';
          bot.currentTask = '';
        }
        bot.lastHeartbeat = result.ts || new Date().toISOString();
        bot.lastResponse = result.output;
        bot.lastLatencyMs = result.latencyMs;

        bot.metrics = bot.metrics || {};
        const limit = bot.metrics.requestsLimit || 1000;
        bot.metrics.requestsTotal = (bot.metrics.requestsTotal || 0) + 1;
        bot.metrics.requestsRemaining = Math.max(0, (bot.metrics.requestsRemaining ?? limit) - 1);
        bot.metrics.tokensUsed = (bot.metrics.tokensUsed || 0) + (result.tokensDelta || 0);
        bot.metrics.loadPct = Math.min(100, Math.round(((limit - bot.metrics.requestsRemaining) / Math.max(1, limit)) * 100));

        this.appendAgentLog(
          bot.id,
          'info',
          `Prompt completed (${result.transport}, ${result.latencyMs}ms, +${result.tokensDelta} tok).`
        );
        this.resilience?.recordSuccess(bot.id);
        const confidence = estimateResponseConfidence({ output: result.output, prompt: cleanPrompt });
        this.banditRouter?.recordOutcome({
          prompt: cleanPrompt,
          armId: bot.id,
          success: true,
          latencyMs: result.latencyMs,
          quality: confidence,
        });
        this.ledger?.append('prompt_completed', {
          botId: bot.id,
          transport: result.transport,
          latencyMs: result.latencyMs,
          tokensDelta: result.tokensDelta,
          confidence,
        });
      }
      this.recordCommandQueue({
        type: 'prompt',
        botId: bot?.id || botId,
        prompt: cleanPrompt,
        status: 'completed',
        transport: result.transport,
        latencyMs: result.latencyMs,
        outputPreview: result.output.slice(0, 140),
      });
      this.emitBotEvent('prompt_completed', bot, { result });
      this.persist({ skipRunCheckpoints: true });

      return {
        bot: this.sanitizeBot(this.getBot(botId)),
        result,
        state: this.getPublicState(),
      };
    } catch (err) {
      bot = this.getBot(botId);
      const remainingInFlight = releaseInFlight();
      if (err instanceof RateLimitError) {
        if (bot && bot.status !== 'standby') {
          this.enterBotRateLimit(bot, err);
        }
        this.recordCommandQueue({
          type: 'prompt',
          botId: bot?.id || botId,
          prompt: cleanPrompt,
          status: 'rate_limited',
          error: err.message,
        });
        this.persist({ skipRunCheckpoints: true });
        throw err;
      }
      if (bot) {
        if (remainingInFlight === 0 && bot.status !== 'rate_limited' && bot.status !== 'standby') {
          bot.status = 'error';
          bot.currentTask = '';
        }
        bot.metrics = bot.metrics || {};
        bot.metrics.errorCount = (bot.metrics.errorCount || 0) + 1;
        this.resilience?.recordFailure(bot.id);
        this.banditRouter?.recordOutcome({
          prompt: cleanPrompt,
          armId: bot.id,
          success: false,
          latencyMs: 1500,
          quality: 0.1,
        });
        this.ledger?.append('prompt_failed', { botId: bot.id, error: err.message });
        this.appendAgentLog(bot.id, 'error', `Prompt failed: ${err.message}`);
      }
      this.recordCommandQueue({
        type: 'prompt',
        botId: bot?.id || botId,
        prompt: cleanPrompt,
        status: 'error',
        error: err.message,
      });
      this.emitBotEvent('prompt_error', bot, { error: err.message });
      this.persist({ skipRunCheckpoints: true });
      throw err;
    } finally {
      releaseInFlight();
    }
  }

  async broadcastPrompt({ prompt, botIds = null, mode = null, systemPrompt = null } = {}) {
    if (typeof prompt !== 'string' || !prompt.trim()) {
      throw Object.assign(new Error('Prompt must be a non-empty string.'), { statusCode: 400 });
    }
    const cleanPrompt = prompt.trim();
    if (mode !== null && mode !== undefined && typeof mode !== 'string') {
      throw Object.assign(new Error('Execution mode must be a string.'), { statusCode: 400 });
    }
    if (systemPrompt !== null && systemPrompt !== undefined && typeof systemPrompt !== 'string') {
      throw Object.assign(new Error('systemPrompt must be a string.'), { statusCode: 400 });
    }
    if (botIds !== null && botIds !== undefined) {
      if (!Array.isArray(botIds) || botIds.some((id) => typeof id !== 'string')) {
        throw Object.assign(new Error('botIds must be an array of bot IDs.'), { statusCode: 400 });
      }
    }

    const targets = Array.isArray(botIds) && botIds.length > 0
      ? botIds.map((id) => {
          const b = this.getBot(id);
          if (!b) {
            throw Object.assign(new Error(`Bot "${id}" not found.`), { statusCode: 404 });
          }
          return b.id;
        })
      : this.state.bots.map((b) => b.id);

    const results = {};
    await Promise.all(
      targets.map(async (botId) => {
        try {
          const data = await this.promptBot(botId, { prompt: cleanPrompt, mode, systemPrompt });
          results[botId] = data.result;
        } catch (err) {
          results[botId] = {
            botId,
            error: err.message,
            statusCode: err instanceof RateLimitError ? 429 : (err.statusCode || 500),
            rateLimited: err instanceof RateLimitError,
            ts: new Date().toISOString(),
          };
        }
      })
    );

    this.recordCommandQueue({
      type: 'broadcast',
      botIds: targets,
      prompt: cleanPrompt,
      status: 'completed',
    });
    this.emitBotEvent('broadcast_completed', null, { botIds: targets, results });
    this.persist({ skipRunCheckpoints: true });

    return {
      results,
      bots: this.getSanitizedBots(),
      state: this.getPublicState(),
    };
  }

  updateBotConfig(botId, payload = {}) {
    const bot = this.getBot(botId);
    if (!bot) {
      throw Object.assign(new Error(`Bot "${botId}" not found.`), { statusCode: 404 });
    }

    // Stage and validate ALL fields before mutating bot or store.secrets (atomic update)
    let nextModel;
    if (payload.model !== undefined) {
      if (typeof payload.model !== 'string' || !payload.model.trim()) {
        throw Object.assign(new Error('Model must be a non-empty string.'), { statusCode: 400 });
      }
      nextModel = payload.model.trim();
    }

    let nextEndpoint;
    if (payload.endpoint !== undefined) {
      if (typeof payload.endpoint !== 'string') {
        throw Object.assign(new Error('Endpoint must be a string.'), { statusCode: 400 });
      }
      const ep = payload.endpoint.trim();
      if (ep) {
        let parsed;
        try {
          parsed = new URL(ep);
        } catch {
          throw Object.assign(new Error('Invalid endpoint URL.'), { statusCode: 400 });
        }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          throw Object.assign(new Error('Endpoint URL must use http or https protocol.'), { statusCode: 400 });
        }
      }
      nextEndpoint = ep;
    }

    let nextExecutionMode;
    if (payload.executionMode !== undefined) {
      if (typeof payload.executionMode !== 'string') {
        throw Object.assign(new Error('executionMode must be a string.'), { statusCode: 400 });
      }
      let nextMode = payload.executionMode.trim();
      if (nextMode === 'live') nextMode = 'live-api';
      if (nextMode === 'local-http') nextMode = 'auto';
      if (!VALID_EXECUTION_MODES.has(nextMode)) {
        throw Object.assign(new Error(`Invalid executionMode "${payload.executionMode}".`), { statusCode: 400 });
      }
      nextExecutionMode = nextMode;
    }

    const tempInput =
      payload.temperature !== undefined
        ? payload.temperature
        : payload.parameters?.temperature !== undefined
          ? payload.parameters.temperature
          : payload.config?.temperature;
    let nextTemp;
    if (tempInput !== undefined) {
      if (
        (typeof tempInput !== 'number' && typeof tempInput !== 'string') ||
        (typeof tempInput === 'string' && tempInput.trim() === '')
      ) {
        throw Object.assign(new Error('Temperature must be a number between 0 and 2.'), { statusCode: 400 });
      }
      const temp = Number(tempInput);
      if (!Number.isFinite(temp) || temp < 0 || temp > 2) {
        throw Object.assign(new Error('Temperature must be a number between 0 and 2.'), { statusCode: 400 });
      }
      nextTemp = temp;
    }

    const maxTokInput =
      payload.maxTokens !== undefined
        ? payload.maxTokens
        : payload.parameters?.maxTokens !== undefined
          ? payload.parameters.maxTokens
          : payload.config?.maxTokens;
    let nextMaxTokens;
    if (maxTokInput !== undefined) {
      if (
        (typeof maxTokInput !== 'number' && typeof maxTokInput !== 'string') ||
        (typeof maxTokInput === 'string' && maxTokInput.trim() === '')
      ) {
        throw Object.assign(new Error('maxTokens must be a positive number.'), { statusCode: 400 });
      }
      const maxTok = Number(maxTokInput);
      if (!Number.isFinite(maxTok) || maxTok < 1) {
        throw Object.assign(new Error('maxTokens must be a positive number.'), { statusCode: 400 });
      }
      nextMaxTokens = Math.round(maxTok);
    }

    const sysInput =
      payload.systemInstructions !== undefined
        ? payload.systemInstructions
        : payload.config?.systemInstructions;
    let nextSys;
    if (sysInput !== undefined) {
      if (typeof sysInput !== 'string') {
        throw Object.assign(new Error('systemInstructions must be a string.'), { statusCode: 400 });
      }
      nextSys = sysInput;
    }

    const apiKeyInput = payload.apiKey !== undefined ? payload.apiKey : payload.config?.apiKey;
    let hasApiKeyUpdate = false;
    if (apiKeyInput !== undefined) {
      if (apiKeyInput !== null && typeof apiKeyInput !== 'string') {
        throw Object.assign(new Error('apiKey must be a string.'), { statusCode: 400 });
      }
      hasApiKeyUpdate = true;
    }

    // Apply all validated mutations atomically
    if (nextModel !== undefined) bot.model = nextModel;
    if (nextEndpoint !== undefined) bot.endpoint = nextEndpoint;
    if (nextExecutionMode !== undefined) bot.executionMode = nextExecutionMode;
    if (nextTemp !== undefined) {
      bot.config = bot.config || {};
      bot.config.temperature = nextTemp;
    }
    if (nextMaxTokens !== undefined) {
      bot.config = bot.config || {};
      bot.config.maxTokens = nextMaxTokens;
    }
    if (nextSys !== undefined) {
      bot.config = bot.config || {};
      bot.config.systemInstructions = nextSys;
      bot.systemInstructions = nextSys;
    }
    if (hasApiKeyUpdate) {
      const keyMeta = this.store.setSecretApiKey(bot.id, apiKeyInput);
      bot.config = bot.config || {};
      bot.config.hasApiKey = keyMeta.hasApiKey;
      bot.config.maskedKey = keyMeta.maskedKey;
    }

    this.appendAgentLog(bot.id, 'info', 'Updated bot configuration.');
    this.emitBotEvent('config_updated', bot);
    this.persist({ skipRunCheckpoints: true });
    return this.sanitizeBot(this.getBot(botId));
  }

  async performBotAction(botId, { action, resetAfterMs = null } = {}) {
    let bot = this.getBot(botId);
    if (!bot) {
      throw Object.assign(new Error(`Bot "${botId}" not found.`), { statusCode: 404 });
    }

    const cleanAction = String(action || '').trim();
    switch (cleanAction) {
      case 'probe': {
        await this.agentManager.probeRuntime(this.state.bots, this.state.capabilities, this.state.antigravity);
        bot = this.getBot(botId);
        this.appendAgentLog(bot.id, 'info', `Runtime probe completed: ${bot.runtimeDetail}`);
        break;
      }
      case 'pause': {
        if (this.botResumeTimers.has(bot.id)) {
          clearTimeout(this.botResumeTimers.get(bot.id));
          this.botResumeTimers.delete(bot.id);
        }
        bot.status = 'standby';
        bot.currentTask = 'Paused';
        bot.rateLimitUntil = null;
        if (bot.rateLimit) bot.rateLimit.resetAt = null;
        this.appendAgentLog(bot.id, 'info', 'Bot paused (standby).');
        break;
      }
      case 'resume': {
        if (this.botResumeTimers.has(bot.id)) {
          clearTimeout(this.botResumeTimers.get(bot.id));
          this.botResumeTimers.delete(bot.id);
        }
        bot.rateLimitUntil = null;
        bot.currentTask = '';
        bot.status = bot.runtimeDetected ? 'online' : 'idle';
        if (bot.rateLimit) bot.rateLimit.resetAt = null;
        this.appendAgentLog(bot.id, 'info', 'Bot resumed.');
        break;
      }
      case 'reset-quota': {
        bot.metrics = bot.metrics || {};
        bot.metrics.requestsRemaining = bot.metrics.requestsLimit || 1000;
        bot.metrics.errorCount = 0;
        bot.metrics.loadPct = 0;
        bot.rateLimitUntil = null;
        if (bot.rateLimit) {
          bot.rateLimit.requestsRemaining = bot.metrics.requestsRemaining;
          bot.rateLimit.resetAt = null;
        }
        if (bot.status === 'rate_limited' || bot.status === 'error') {
          bot.status = bot.runtimeDetected ? 'online' : 'idle';
          bot.currentTask = '';
        }
        this.appendAgentLog(bot.id, 'info', 'Quota and error counters reset.');
        break;
      }
      case 'simulate-limit': {
        const ms = validateCooldownMs(resetAfterMs, bot.defaultCooldownMs || 8000);
        this.enterBotRateLimit(
          bot,
          new RateLimitError({
            agentId: bot.id,
            retryAfterMs: ms,
            reason: `Simulated HTTP 429 cooldown (${ms}ms)`,
          })
        );
        break;
      }
      case 'clear-logs': {
        bot.logs = [];
        break;
      }
      default: {
        throw Object.assign(new Error(`Invalid bot action "${cleanAction}".`), { statusCode: 400 });
      }
    }

    this.emitBotEvent(`action_${cleanAction}`, bot);
    this.persist({ skipRunCheckpoints: true });
    return {
      bot: this.sanitizeBot(this.getBot(botId)),
      state: this.getPublicState(),
    };
  }

  // --- Orchestrated Multi-Bot Runs ---

  /**
   * Start a new orchestration run across the 4 SHADOW OS bots.
   */
  async startRun({ goal, targetRepoIds = [], simulateLimitOnStep = null, stepDelayMs = 450 }) {
    if (typeof goal !== 'string' || !goal.trim()) {
      throw Object.assign(new Error('Goal must be a non-empty string.'), { statusCode: 400 });
    }
    const cleanGoal = goal.trim();
    if (stepDelayMs !== undefined && stepDelayMs !== null) {
      if (typeof stepDelayMs !== 'number' || !Number.isFinite(stepDelayMs) || stepDelayMs < 0) {
        throw Object.assign(new Error('stepDelayMs must be a non-negative finite number.'), { statusCode: 400 });
      }
    }
    const safeDelayMs = stepDelayMs ?? 450;
    const safeTargetRepoIds = Array.isArray(targetRepoIds)
      ? targetRepoIds.filter((id) => typeof id === 'string')
      : [];

    const id = `run-${crypto.randomUUID().slice(0, 8)}`;
    const now = new Date().toISOString();
    const run = {
      id,
      goal: cleanGoal,
      appName: cleanGoal.length > 48 ? `${cleanGoal.slice(0, 45)}...` : cleanGoal,
      targetRepoIds: safeTargetRepoIds,
      simulateLimitOnStep: simulateLimitOnStep ?? null,
      status: 'planning',
      currentStepIndex: 0,
      steps: [],
      mediatorSummary: 'Muse Mediator is organizing your request across Claude, Muse, GPT, Grok, and Gemini...',
      mediatorFeed: [
        {
          ts: now,
          speaker: 'Muse Mediator',
          text: `Got it! Starting SHADOW OS 5-bot plan for: "${cleanGoal}"`,
          kind: 'planning',
        },
      ],
      rateLimit: null,
      launchableApp: null,
      stepDelayMs: safeDelayMs,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
    };

    this.state.runs.unshift(run);
    this.state.activeRunId = run.id;

    const muse = this.getAgent('muse');
    if (muse && muse.status !== 'rate_limited' && muse.status !== 'standby') {
      muse.status = 'running';
      muse.currentTask = 'Translating goal into 5-bot plan';
    }
    this.persist({ dirtyRunId: run.id });

    const token = (this.runExecTokens.get(run.id) || 0) + 1;
    this.runExecTokens.set(run.id, token);

    // Generate plan asynchronously so API returns immediately with the live Planning run
    const execPromise = this.planAndExecuteRun(run.id, { simulateLimitOnStep, execToken: token })
      .catch((err) => {
        const r = this.getRun(run.id);
        if (
          r &&
          r.status !== 'paused' &&
          r.status !== 'waiting_for_limit' &&
          this.runExecTokens.get(run.id) === token
        ) {
          r.status = 'failed';
          r.error = err.message;
          this.persist({ dirtyRunId: r.id });
        }
      })
      .finally(() => {
        if (this.activeExecutions.get(run.id) === execPromise) {
          this.activeExecutions.delete(run.id);
        }
      });
    this.activeExecutions.set(run.id, execPromise);

    return run;
  }

  async planAndExecuteRun(runId, { simulateLimitOnStep = null, execToken = null } = {}) {
    let run = this.getRun(runId);
    const token = execToken ?? this.runExecTokens.get(runId);
    if (!run || run.status !== 'planning' || (token && this.runExecTokens.get(runId) !== token)) return;

    const repos = this.state.repos.filter((r) => run.targetRepoIds.includes(r.id));
    const { mediatorNote, steps } = await this.agentManager.planGoal({
      goal: run.goal,
      repos,
      agents: this.state.bots,
    });

    run = this.getRun(runId);
    if (!run || run.status !== 'planning' || (token && this.runExecTokens.get(runId) !== token)) {
      return;
    }

    const effectiveLimitStep = simulateLimitOnStep ?? run.simulateLimitOnStep;
    if (effectiveLimitStep && Number.isInteger(effectiveLimitStep)) {
      const target = steps[effectiveLimitStep - 1];
      if (target) {
        target.simulateRateLimitOnce = true;
      }
    }
    run.simulateLimitOnStep = null;

    run.steps = steps;
    try {
      const dagNodes = steps.map((s, idx) => ({
        id: s.id,
        title: s.title,
        botId: s.botId || s.assignedAgentId,
        durationMs: run.stepDelayMs ?? 450,
        deps:
          idx === 0
            ? []
            : idx === steps.length - 1 && steps.length > 2
              ? steps.slice(1, -1).map((mid) => mid.id)
              : [steps[0].id],
      }));
      run.dagAnalysis = analyzeDag(dagNodes);
      this.lastDagAnalysis = run.dagAnalysis;
      this.ledger?.append('run_dag_planned', {
        runId: run.id,
        criticalPath: run.dagAnalysis.criticalPath,
        waves: run.dagAnalysis.waves,
        speedup: run.dagAnalysis.theoreticalSpeedup,
      });
    } catch {
      run.dagAnalysis = null;
    }
    run.mediatorSummary = mediatorNote;
    this.appendRunFeed(run, 'Muse Mediator', mediatorNote, 'planning');

    const muse = this.getAgent('muse');
    if (muse && (this.inFlightBotPrompts.get('muse') || 0) === 0 && muse.status === 'running') {
      muse.status = muse.runtimeDetected ? 'online' : 'idle';
      muse.currentTask = '';
    }

    run.status = 'building';
    run.updatedAt = new Date().toISOString();
    this.persist({ dirtyRunId: run.id });

    await this.executeFromCheckpoint(runId, { execToken: token });
  }

  /**
   * Resume/continue executing steps from `run.currentStepIndex`, checkpointing after every step.
   */
  async executeFromCheckpoint(runId, { execToken = null } = {}) {
    if (execToken === null && this.activeExecutions.has(runId)) return;
    let run = this.getRun(runId);
    if (!run) return;

    const token = execToken ?? (this.runExecTokens.get(runId) || 1);
    if (execToken === null && !this.runExecTokens.has(runId)) {
      this.runExecTokens.set(runId, token);
    }
    const repos = this.state.repos.filter((r) => run.targetRepoIds.includes(r.id));

    while (run.currentStepIndex < run.steps.length) {
      run = this.getRun(runId);
      if (!run || run.status !== 'building' || this.runExecTokens.get(runId) !== token) {
        return;
      }

      const step = run.steps[run.currentStepIndex];
      let agent = this.getAgent(step.assignedAgentId);

      if (agent && agent.status === 'rate_limited' && agent.rateLimitUntil) {
        const remaining = new Date(agent.rateLimitUntil).getTime() - Date.now();
        if (remaining > 0) {
          this.enterRateLimitPause(
            run,
            step,
            agent,
            new RateLimitError({
              agentId: agent.id,
              retryAfterMs: remaining,
              reason: `${agent.name} is currently rate-limited. Resumes automatically in ${Math.ceil(remaining / 1000)}s.`,
            })
          );
          return;
        }
        agent.rateLimitUntil = null;
        if (agent.rateLimit) agent.rateLimit.resetAt = null;
      }

      step.status = 'running';
      step.startedAt = step.startedAt || new Date().toISOString();
      if (agent) {
        if (agent.status !== 'standby') {
          agent.status = 'running';
          agent.currentTask = step.title;
        }
        agent.lastHeartbeat = new Date().toISOString();
        this.appendAgentLog(agent.id, 'info', `Started step: ${step.title}`);
        this.emitBotEvent('step_started', agent, { runId: run.id, stepId: step.id });
      }
      this.persist({ dirtyRunId: run.id });

      run = this.getRun(runId);
      agent = this.getAgent(step.assignedAgentId);

      try {
        const result = await this.agentManager.executeStep({
          agent,
          step,
          run,
          repos,
          stepDelayMs: run.stepDelayMs ?? 450,
        });

        run = this.getRun(runId);
        agent = this.getAgent(step.assignedAgentId);
        if (!run || run.status !== 'building' || this.runExecTokens.get(runId) !== token) {
          return;
        }

        step.status = 'completed';
        step.output = result.output;
        step.completedAt = new Date().toISOString();

        if (agent) {
          if (
            (this.inFlightBotPrompts.get(agent.id) || 0) === 0 &&
            agent.status !== 'rate_limited' &&
            agent.status !== 'standby'
          ) {
            agent.status = agent.runtimeDetected ? 'online' : 'idle';
            agent.currentTask = '';
          }
          agent.lastHeartbeat = new Date().toISOString();
          agent.lastResponse = result.output;
          agent.lastLatencyMs = result.latencyMs || run.stepDelayMs || 45;
          agent.metrics = agent.metrics || {};
          const limit = agent.metrics.requestsLimit || 1000;
          agent.metrics.requestsTotal = (agent.metrics.requestsTotal || 0) + 1;
          agent.metrics.requestsRemaining = Math.max(0, (agent.metrics.requestsRemaining ?? limit) - 1);
          agent.metrics.tokensUsed = (agent.metrics.tokensUsed || 0) + (result.tokensDelta || 250);
          agent.metrics.loadPct = Math.min(100, Math.round(((limit - agent.metrics.requestsRemaining) / Math.max(1, limit)) * 100));
          this.appendAgentLog(agent.id, 'info', `Completed step: ${step.title}`);
          this.emitBotEvent('step_completed', agent, { runId: run.id, stepId: step.id });
        }

        this.appendRunFeed(run, agent?.name || step.assignedAgentId, result.plainUpdate, 'building');
        run.currentStepIndex += 1;
        run.updatedAt = new Date().toISOString();
        this.persist({ dirtyRunId: run.id });
      } catch (err) {
        run = this.getRun(runId);
        agent = this.getAgent(step.assignedAgentId);
        if (
          !run ||
          run.status === 'paused' ||
          run.status === 'waiting_for_limit' ||
          this.runExecTokens.get(runId) !== token
        ) {
          return;
        }
        if (err instanceof RateLimitError) {
          this.enterRateLimitPause(run, step, agent, err);
          return;
        }
        step.status = 'failed';
        step.output = err.message;
        if (agent) {
          if (
            (this.inFlightBotPrompts.get(agent.id) || 0) === 0 &&
            agent.status !== 'rate_limited' &&
            agent.status !== 'standby'
          ) {
            agent.status = 'error';
            agent.currentTask = '';
          }
          agent.metrics = agent.metrics || {};
          agent.metrics.errorCount = (agent.metrics.errorCount || 0) + 1;
          this.appendAgentLog(agent.id, 'error', err.message);
          this.emitBotEvent('step_error', agent, { runId: run.id, error: err.message });
        }
        run.status = 'failed';
        run.error = err.message;
        this.persist({ dirtyRunId: run.id });
        return;
      }
    }

    // All steps completed -> Ready!
    run = this.getRun(runId);
    if (!run || run.status !== 'building' || this.runExecTokens.get(runId) !== token) return;
    const generatedApp = this.appLauncher.generateRunApp({ run, repos });
    run.launchableApp = generatedApp;
    run.status = 'ready';
    run.rateLimit = null;
    run.completedAt = new Date().toISOString();
    run.updatedAt = run.completedAt;
    this.appendRunFeed(
      run,
      'Muse Mediator',
      'Everything is finished and saved! Click "Launch App" to open your SHADOW OS app.',
      'ready'
    );
    this.persist({ dirtyRunId: run.id });
  }

  /**
   * Transition run into `waiting_for_limit`, save exact step checkpoint to disk,
   * and schedule automatic resume when cooldown elapses.
   */
  enterRateLimitPause(run, step, agent, rateLimitErr) {
    const liveRun = run ? (this.getRun(run.id) || run) : null;
    const liveAgent = agent ? (this.getAgent(agent.id) || agent) : null;
    const rawRetry = Number(rateLimitErr.retryAfterMs);
    const retryAfterMs = Math.min(
      Math.max(200, Math.round(Number.isFinite(rawRetry) && rawRetry > 0 ? rawRetry : 10000)),
      MAX_COOLDOWN_MS
    );
    const resumeAt = new Date(Date.now() + retryAfterMs).toISOString();

    if (step && (step.status === 'running' || step.status === 'pending')) {
      step.status = 'paused_for_limit';
    }
    if (liveAgent && liveAgent.status !== 'standby') {
      liveAgent.status = 'rate_limited';
      liveAgent.currentTask = `Waiting for limit (${Math.ceil(retryAfterMs / 1000)}s)`;
      liveAgent.rateLimitUntil = resumeAt;
      liveAgent.rateLimit = liveAgent.rateLimit || {};
      liveAgent.rateLimit.resetAt = resumeAt;
      liveAgent.metrics = liveAgent.metrics || {};
      liveAgent.metrics.errorCount = (liveAgent.metrics.errorCount || 0) + 1;
      this.appendAgentLog(liveAgent.id, 'warn', `Rate limit pause: ${rateLimitErr.reason}. Resume at ${resumeAt}`);
      this.emitBotEvent('rate_limited', liveAgent, { runId: liveRun?.id, retryAfterMs, resumeAt });
    }

    if (liveRun) {
      this.runExecTokens.set(liveRun.id, (this.runExecTokens.get(liveRun.id) || 0) + 1);
      liveRun.status = 'waiting_for_limit';
      liveRun.rateLimit = {
        agentId: rateLimitErr.agentId,
        reason: rateLimitErr.reason,
        triggeredAt: new Date().toISOString(),
        resumeAt,
        retryAfterMs,
        attempt: (liveRun.rateLimit?.attempt || 0) + 1,
      };
      liveRun.updatedAt = new Date().toISOString();

      this.appendRunFeed(
        liveRun,
        'Muse Mediator',
        `Hit an API limit on ${liveAgent?.name || rateLimitErr.agentId}. Progress is safely saved to disk at step ${liveRun.currentStepIndex + 1} of ${liveRun.steps.length} — resuming automatically in ${Math.ceil(retryAfterMs / 1000)}s.`,
        'limit'
      );

      this.persist({ dirtyRunId: liveRun.id });
      this.scheduleAutoResume(liveRun.id, retryAfterMs);
    } else {
      this.persist({ skipRunCheckpoints: true });
    }
  }

  scheduleAutoResume(runId, delayMs) {
    if (this.resumeTimers.has(runId)) {
      clearTimeout(this.resumeTimers.get(runId));
    }
    const timer = setTimeout(() => {
      this.resumeTimers.delete(runId);
      this.resumeRun(runId).catch(() => {});
    }, Math.max(50, delayMs));
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
    this.resumeTimers.set(runId, timer);
  }

  triggerRateLimit(runId, { agentId = null, retryAfterMs = 8000, reason = null } = {}) {
    const run = this.getRun(runId);
    if (!run) throw Object.assign(new Error('Run not found.'), { statusCode: 404 });
    if (run.status === 'ready') throw Object.assign(new Error('Run is already finished.'), { statusCode: 400 });

    let explicitAgent = null;
    if (agentId !== null && agentId !== undefined) {
      if (typeof agentId !== 'string' || !agentId.trim()) {
        throw Object.assign(new Error('agentId must be a non-empty string.'), { statusCode: 400 });
      }
      const trimmedId = agentId.trim();
      explicitAgent = this.getAgent(trimmedId);
      if (!explicitAgent) {
        throw Object.assign(new Error(`Bot "${trimmedId}" not found.`), { statusCode: 404 });
      }
    }

    const validatedMs = validateCooldownMs(retryAfterMs, 8000);
    const currentStep = run.steps[run.currentStepIndex] || run.steps[0];
    const targetAgentId = explicitAgent ? explicitAgent.id : (currentStep?.assignedAgentId || 'claude');
    const agent = explicitAgent || this.getAgent(targetAgentId);

    const err = new RateLimitError({
      agentId: targetAgentId,
      retryAfterMs: validatedMs,
      reason: reason || `${agent?.name || targetAgentId} hit rate limit (HTTP 429). Checkpoint saved to disk.`,
    });
    this.enterRateLimitPause(run, currentStep, agent, err);
    return this.getRun(runId);
  }

  pauseRun(runId) {
    const run = this.getRun(runId);
    if (!run) throw Object.assign(new Error('Run not found.'), { statusCode: 404 });
    if (this.resumeTimers.has(runId)) {
      clearTimeout(this.resumeTimers.get(runId));
      this.resumeTimers.delete(runId);
    }
    this.runExecTokens.set(runId, (this.runExecTokens.get(runId) || 0) + 1);
    if (run.status === 'building' || run.status === 'planning' || run.status === 'waiting_for_limit') {
      const limitAgentId = run.rateLimit?.agentId || null;
      run.status = 'paused';
      const step = run.steps[run.currentStepIndex];
      if (step && step.status === 'running') step.status = 'pending';
      for (const a of this.state.bots) {
        const isIdlePrompt = (this.inFlightBotPrompts.get(a.id) || 0) === 0;
        if ((a.status === 'running' && isIdlePrompt) || (a.status === 'rate_limited' && a.id === limitAgentId)) {
          a.status = a.runtimeDetected ? 'online' : 'idle';
          a.currentTask = '';
          if (a.id === limitAgentId) {
            a.rateLimitUntil = null;
            if (a.rateLimit) a.rateLimit.resetAt = null;
          }
        }
      }
      this.appendRunFeed(run, 'Muse Mediator', 'Paused safely and saved checkpoint to disk.', 'paused');
      this.persist({ dirtyRunId: run.id });
    }
    return this.getRun(runId);
  }

  async resumeRun(runId) {
    let run = this.getRun(runId);
    if (!run) throw Object.assign(new Error('Run not found.'), { statusCode: 404 });
    if (run.status === 'ready') return run;

    if ((run.status === 'building' || run.status === 'planning') && this.activeExecutions.has(runId)) {
      await this.activeExecutions.get(runId).catch(() => {});
      return this.getRun(runId);
    }

    if (this.resumeTimers.has(runId)) {
      clearTimeout(this.resumeTimers.get(runId));
      this.resumeTimers.delete(runId);
    }

    const myToken = (this.runExecTokens.get(runId) || 0) + 1;
    this.runExecTokens.set(runId, myToken);

    const resumePromise = (async () => {
      const prevExec = this.activeExecutions.get(runId);
      if (prevExec) {
        await prevExec.catch(() => {});
      }

      run = this.getRun(runId);
      if (!run || run.status === 'ready') return run;
      if (this.runExecTokens.get(runId) !== myToken) {
        const activeToken = this.runExecTokens.get(runId);
        const latest = this.latestResume.get(runId);
        if (latest && latest.token === activeToken) {
          await latest.promise.catch(() => {});
          return this.getRun(runId);
        }
        if ((run.status === 'building' || run.status === 'planning') && this.activeExecutions.has(runId)) {
          await this.activeExecutions.get(runId).catch(() => {});
        }
        return this.getRun(runId);
      }

      const associatedBotIds = new Set();
      if (run.rateLimit?.agentId) {
        associatedBotIds.add(run.rateLimit.agentId);
      }
      const currentStep = run.steps?.[run.currentStepIndex];
      if (currentStep?.assignedAgentId) {
        associatedBotIds.add(currentStep.assignedAgentId);
      }
      for (const s of run.steps || []) {
        if ((s.status === 'paused_for_limit' || s.status === 'running') && s.assignedAgentId) {
          associatedBotIds.add(s.assignedAgentId);
        }
      }

      for (const botId of associatedBotIds) {
        const agent = this.getAgent(botId);
        if (agent && agent.status === 'rate_limited') {
          if (this.botResumeTimers.has(agent.id)) {
            clearTimeout(this.botResumeTimers.get(agent.id));
            this.botResumeTimers.delete(agent.id);
          }
          agent.status = agent.runtimeDetected ? 'online' : 'idle';
          agent.currentTask = '';
          agent.rateLimitUntil = null;
          if (agent.rateLimit) agent.rateLimit.resetAt = null;
          if ((agent.metrics?.requestsRemaining ?? 0) <= 0) {
            agent.metrics.requestsRemaining = agent.metrics.requestsLimit || 1000;
          }
        }
      }

      if (!Array.isArray(run.steps) || run.steps.length === 0) {
        run.status = 'planning';
        run.rateLimit = null;
        run.updatedAt = new Date().toISOString();
        this.appendRunFeed(
          run,
          'Muse Mediator',
          'Resumed planning from saved disk checkpoint.',
          'planning'
        );
        const muse = this.getAgent('muse');
        if (muse && muse.status !== 'rate_limited' && muse.status !== 'standby') {
          muse.status = 'running';
          muse.currentTask = 'Translating goal into 5-bot plan';
        }
        this.persist({ dirtyRunId: run.id });

        const execPromise = this.planAndExecuteRun(runId, {
          simulateLimitOnStep: run.simulateLimitOnStep ?? null,
          execToken: myToken,
        })
          .catch((err) => {
            const r = this.getRun(runId);
            if (
              r &&
              r.status !== 'paused' &&
              r.status !== 'waiting_for_limit' &&
              this.runExecTokens.get(runId) === myToken
            ) {
              r.status = 'failed';
              r.error = err.message;
              this.persist({ dirtyRunId: r.id });
            }
          })
          .finally(() => {
            if (this.activeExecutions.get(runId) === execPromise) {
              this.activeExecutions.delete(runId);
            }
          });
        this.activeExecutions.set(runId, execPromise);
        await execPromise;
        return this.getRun(runId);
      }

      run.status = 'building';
      run.rateLimit = null;
      run.updatedAt = new Date().toISOString();
      this.appendRunFeed(
        run,
        'Muse Mediator',
        `Resumed automatically from saved disk checkpoint (step ${run.currentStepIndex + 1} of ${run.steps.length}).`,
        'building'
      );
      this.persist({ dirtyRunId: run.id });

      const execPromise = this.executeFromCheckpoint(runId, { execToken: myToken })
        .finally(() => {
          if (this.activeExecutions.get(runId) === execPromise) {
            this.activeExecutions.delete(runId);
          }
        });
      this.activeExecutions.set(runId, execPromise);
      await execPromise;
      return this.getRun(runId);
    })();

    const entry = { token: myToken, promise: resumePromise };
    this.latestResume.set(runId, entry);
    try {
      return await resumePromise;
    } finally {
      if (this.latestResume.get(runId) === entry) {
        this.latestResume.delete(runId);
      }
    }
  }

  // --- Inspector Mode Compatibility Mutations ---

  updateAgentInstructions(agentId, payload) {
    return this.updateBotConfig(agentId, payload);
  }

  addMcpServer(agentId, { name, transport = 'stdio', endpoint, tools = [] } = {}) {
    const agent = this.getAgent(agentId);
    if (!agent) throw Object.assign(new Error('Bot not found.'), { statusCode: 404 });
    if (typeof name !== 'string' || !name.trim() || typeof endpoint !== 'string' || !endpoint.trim()) {
      throw Object.assign(new Error('MCP server name and endpoint are required.'), { statusCode: 400 });
    }
    const cleanTransport = typeof transport === 'string' && transport.trim() ? transport.trim() : 'stdio';
    const server = {
      id: `mcp-${crypto.randomUUID().slice(0, 6)}`,
      name: name.trim(),
      transport: cleanTransport,
      endpoint: endpoint.trim(),
      status: 'connected',
      latencyMs: 19,
      tools: Array.isArray(tools)
        ? tools
        : String(tools || '')
            .split(',')
            .map((t) => t.trim())
            .filter(Boolean),
    };
    agent.mcpServers.push(server);
    this.appendAgentLog(agent.id, 'info', `Connected MCP server "${server.name}" (${server.transport}).`);
    this.emitBotEvent('mcp_added', agent, { server });
    this.persist({ skipRunCheckpoints: true });
    return this.sanitizeBot(this.getAgent(agentId));
  }

  toggleMcpServer(agentId, mcpId) {
    const agent = this.getAgent(agentId);
    if (!agent) throw Object.assign(new Error('Bot not found.'), { statusCode: 404 });
    const server = agent.mcpServers.find((m) => m.id === mcpId);
    if (!server) throw Object.assign(new Error('MCP server not found.'), { statusCode: 404 });
    server.status = server.status === 'connected' ? 'standby' : 'connected';
    this.appendAgentLog(agent.id, 'info', `MCP server "${server.name}" set to ${server.status}.`);
    this.emitBotEvent('mcp_toggled', agent, { server });
    this.persist({ skipRunCheckpoints: true });
    return this.sanitizeBot(this.getAgent(agentId));
  }

  addSkill(agentId, { name, description = '', source = 'workspace://custom-skill/SKILL.md', content = '' } = {}) {
    const agent = this.getAgent(agentId);
    if (!agent) throw Object.assign(new Error('Bot not found.'), { statusCode: 404 });
    if (typeof name !== 'string' || !name.trim()) {
      throw Object.assign(new Error('Skill name is required.'), { statusCode: 400 });
    }
    const cleanName = name.trim();
    const cleanDescription = typeof description === 'string' ? description.trim() : '';
    const cleanSource = typeof source === 'string' && source.trim() ? source.trim() : 'workspace://custom-skill/SKILL.md';
    const cleanContent = typeof content === 'string' ? content.trim() : '';
    const skill = {
      id: `skill-${crypto.randomUUID().slice(0, 6)}`,
      name: cleanName,
      description: cleanDescription || 'Custom skill attached via SHADOW OS.',
      source: cleanSource,
      enabled: true,
      content: cleanContent || `Follow instructions for ${cleanName}.`,
    };
    agent.skills.push(skill);
    this.appendAgentLog(agent.id, 'info', `Added skill "${skill.name}".`);
    this.emitBotEvent('skill_added', agent, { skill });
    this.persist({ skipRunCheckpoints: true });
    return this.sanitizeBot(this.getAgent(agentId));
  }

  toggleSkill(agentId, skillId) {
    const agent = this.getAgent(agentId);
    if (!agent) throw Object.assign(new Error('Bot not found.'), { statusCode: 404 });
    const skill = agent.skills.find((s) => s.id === skillId);
    if (!skill) throw Object.assign(new Error('Skill not found.'), { statusCode: 404 });
    skill.enabled = !skill.enabled;
    this.appendAgentLog(agent.id, 'info', `Skill "${skill.name}" ${skill.enabled ? 'enabled' : 'disabled'}.`);
    this.emitBotEvent('skill_toggled', agent, { skill });
    this.persist({ skipRunCheckpoints: true });
    return this.sanitizeBot(this.getAgent(agentId));
  }

  togglePlugin(agentId, pluginId) {
    const agent = this.getAgent(agentId);
    if (!agent) throw Object.assign(new Error('Bot not found.'), { statusCode: 404 });
    const plugin = agent.plugins.find((p) => p.id === pluginId);
    if (!plugin) throw Object.assign(new Error('Plugin not found.'), { statusCode: 404 });
    plugin.status = plugin.status === 'enabled' ? 'disabled' : 'enabled';
    this.appendAgentLog(agent.id, 'info', `Plugin "${plugin.name}" ${plugin.status}.`);
    this.emitBotEvent('plugin_toggled', agent, { plugin });
    this.persist({ skipRunCheckpoints: true });
    return this.sanitizeBot(this.getAgent(agentId));
  }

  setAgentForceRateLimit(agentId, enabled = true) {
    const agent = this.getAgent(agentId);
    if (!agent) throw Object.assign(new Error('Bot not found.'), { statusCode: 404 });
    agent.forceRateLimitNext = Boolean(enabled);
    this.appendAgentLog(
      agent.id,
      'warn',
      enabled ? 'Armed simulated HTTP 429 rate-limit trigger for next step.' : 'Cleared simulated rate-limit trigger.'
    );
    this.emitBotEvent('force_rate_limit', agent, { enabled: agent.forceRateLimitNext });
    this.persist({ skipRunCheckpoints: true });
    return this.sanitizeBot(this.getAgent(agentId));
  }

  async cloneRepo(repoUrl) {
    const repo = await this.repoManager.cloneRepo(repoUrl);
    this.state.repos.unshift(repo);
    this.appendAgentLog('claude', 'info', `Cloned repository ${repo.name} (${repo.scan?.branch || 'main'}).`);
    this.emitBotEvent('repo_cloned', this.getBot('claude'), { repo });
    this.persist({ skipRunCheckpoints: true });
    return repo;
  }

  async pullRepo(repoId) {
    const idx = this.state.repos.findIndex((r) => r.id === repoId);
    if (idx === -1) throw Object.assign(new Error('Repository not found.'), { statusCode: 404 });
    const updated = await this.repoManager.pullRepo(this.state.repos[idx]);
    this.state.repos[idx] = updated;
    this.persist({ skipRunCheckpoints: true });
    return updated;
  }

  deleteRepo(repoId) {
    const idx = this.state.repos.findIndex((r) => r.id === repoId);
    if (idx === -1) throw Object.assign(new Error('Repository not found.'), { statusCode: 404 });
    const [removed] = this.state.repos.splice(idx, 1);
    this.repoManager.deleteRepoFiles(removed);
    this.persist({ skipRunCheckpoints: true });
    return removed;
  }

  launchApp(runId) {
    const run = this.getRun(runId);
    if (!run) throw Object.assign(new Error('Run not found.'), { statusCode: 404 });
    if (!run.launchableApp) {
      const repos = this.state.repos.filter((r) => run.targetRepoIds.includes(r.id));
      run.launchableApp = this.appLauncher.generateRunApp({ run, repos });
    }
    run.launchableApp.status = 'running';
    run.launchableApp.lastLaunchedAt = new Date().toISOString();
    this.persist({ dirtyRunId: run.id });
    return run.launchableApp;
  }

  // --- SHADOW OS Capabilities, J-Router, Cortex/ASMOSS, Voice & Obsidian ---

  getCapabilities() {
    this.state.capabilities = this.store.sanitizeCapabilitiesState(this.state.capabilities);
    return this.state.capabilities;
  }

  async updateCapabilities(patch = {}) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw Object.assign(new Error('Capabilities patch must be a JSON object.'), { statusCode: 400 });
    }

    const current = this.getCapabilities();

    // Handle secret keys safely in StateStore.secrets
    if (patch.cortexApiKey !== undefined) {
      if (patch.cortexApiKey !== null && typeof patch.cortexApiKey !== 'string') {
        throw Object.assign(new Error('cortexApiKey must be a string.'), { statusCode: 400 });
      }
      this.store.setSecretApiKey('cortex', patch.cortexApiKey);
    }
    if (patch.openaiVoiceApiKey !== undefined) {
      if (patch.openaiVoiceApiKey !== null && typeof patch.openaiVoiceApiKey !== 'string') {
        throw Object.assign(new Error('openaiVoiceApiKey must be a string.'), { statusCode: 400 });
      }
      this.store.setSecretApiKey('openai-voice', patch.openaiVoiceApiKey);
    }

    // Deep-merge sections cleanly
    const merged = {
      ...current,
      backends: {
        ...current.backends,
        ...(patch.backends || {}),
        claudeCode: {
          ...current.backends.claudeCode,
          ...(patch.backends?.claudeCode || {}),
        },
        cortex: {
          ...current.backends.cortex,
          ...(patch.backends?.cortex || {}),
        },
      },
      localModel: {
        ...current.localModel,
        ...(patch.localModel || {}),
      },
      router: {
        ...current.router,
        ...(patch.router || {}),
        stats: {
          ...current.router.stats,
          ...(patch.router?.stats || {}),
        },
      },
      voice: {
        ...current.voice,
        ...(patch.voice || {}),
        local: {
          ...current.voice.local,
          ...(patch.voice?.local || {}),
        },
        openaiLive: {
          ...current.voice.openaiLive,
          ...(patch.voice?.openaiLive || {}),
        },
      },
      obsidian: {
        ...current.obsidian,
        ...(patch.obsidian || {}),
      },
      openjarvis: {
        ...current.openjarvis,
        ...(patch.openjarvis || {}),
      },
      customization: {
        ...current.customization,
        ...(patch.customization || {}),
      },
    };

    // Sync Claude Code primary model if changed via capabilities
    if (patch.backends?.claudeCode?.model) {
      const claudeBot = this.getBot('claude');
      if (claudeBot) claudeBot.model = String(patch.backends.claudeCode.model).trim();
    }

    this.state.capabilities = sanitizeCapabilities(merged, (id) => this.store.getSecretMeta(id));
    if (this.openJarvis && this.state.capabilities.openjarvis?.endpoint) {
      this.openJarvis.setBaseUrl(this.state.capabilities.openjarvis.endpoint);
    }
    await this.agentManager.probeRuntime(this.state.bots, this.state.capabilities, this.state.antigravity);
    this.persist({ skipRunCheckpoints: true });
    return this.getCapabilities();
  }

  async resetCapabilities() {
    this.state.capabilities = createDefaultCapabilities();
    await this.agentManager.probeRuntime(this.state.bots, this.state.capabilities, this.state.antigravity);
    this.persist({ skipRunCheckpoints: true });
    return this.getCapabilities();
  }

  async dispatchViaRouter({
    prompt,
    target = 'j',
    mode = null,
    systemPrompt = null,
    obsidianNotePath = null,
  } = {}) {
    if (typeof prompt !== 'string' || !prompt.trim()) {
      throw Object.assign(new Error('Prompt must be a non-empty string.'), { statusCode: 400 });
    }
    const cleanPrompt = prompt.trim();
    const caps = this.getCapabilities();

    let contextPrefix = '';
    if (obsidianNotePath && typeof obsidianNotePath === 'string' && obsidianNotePath.trim()) {
      const note = readObsidianNote(caps.obsidian?.vaultPath, obsidianNotePath.trim());
      contextPrefix = `[Obsidian Note: ${note.path}]\n${note.content.slice(0, 3000)}\n\n`;
    } else if (
      caps.openjarvis?.useForMemory &&
      this.openJarvis?.status?.online &&
      this.openJarvis?.status?.rustReady &&
      (target === 'openjarvis' || target === 'oj-react' || target === 'oj-research')
    ) {
      try {
        const mem = await this.openJarvis.searchMemory({ query: cleanPrompt, topK: 3 });
        const hits = Array.isArray(mem?.results) ? mem.results.filter((r) => r?.content) : [];
        if (hits.length > 0) {
          contextPrefix = `[OpenJarvis Memory Context]\n${hits.map((h, i) => `${i + 1}. ${String(h.content).slice(0, 500)}`).join('\n')}\n\n`;
        }
      } catch {
        // Memory enrichment is best-effort
      }
    }

    const customPrefix = String(caps.customization?.systemPromptPrefix || '').trim();
    const effectiveSystemPrompt = [customPrefix, systemPrompt].filter(Boolean).join('\n\n') || null;
    const effectivePrompt = `${contextPrefix}${cleanPrompt}`;

    const rawTarget = String(target || 'j').trim().toLowerCase();
    const availableArms = ['asmoss', 'cortex', ...this.state.bots.map((b) => b.id)];
    const banditAnalysis = this.banditRouter?.scoreCandidates({
      prompt: cleanPrompt,
      candidates: availableArms,
      policy: caps.router?.policy || 'cost-saver',
    });
    const decision =
      rawTarget === 'j' || rawTarget === 'auto'
        ? routeWithJ({ prompt: cleanPrompt, capabilities: caps, bots: this.state.bots })
        : {
            router: 'direct',
            policy: caps.router?.policy || 'cost-saver',
            target: rawTarget,
            isLocal:
              rawTarget === 'asmoss' ||
              rawTarget === 'cortex' ||
              rawTarget === 'muse' ||
              rawTarget === 'openjarvis' ||
              rawTarget === 'oj-react' ||
              rawTarget === 'oj-research',
            backend:
              rawTarget === 'claude'
                ? 'claude-code'
                : rawTarget === 'openjarvis' || rawTarget === 'oj-react' || rawTarget === 'oj-research'
                  ? 'openjarvis'
                  : rawTarget,
            model:
              rawTarget === 'asmoss'
                ? caps.localModel?.modelId || 'asmoss'
                : rawTarget === 'cortex'
                  ? caps.backends?.cortex?.model || 'asmoss'
                  : rawTarget === 'openjarvis' || rawTarget === 'oj-react' || rawTarget === 'oj-research'
                    ? caps.openjarvis?.defaultModel || this.openJarvis?.status?.model || 'qwen3:0.6b'
                    : this.getBot(rawTarget)?.model || '',
            reason: `Direct target -> ${rawTarget.toUpperCase()}`,
            ts: new Date().toISOString(),
          };
    if (banditAnalysis) {
      decision.bandit = banditAnalysis;
    }

    let result;
    let bot = null;
    let resolvedTarget = decision.target;

    const hasLiveBotRuntime = (botId) => {
      const candidate = this.getBot(botId);
      if (!candidate) return false;
      if (candidate.status === 'rate_limited' || candidate.status === 'standby' || candidate.executionMode === 'standby') {
        return false;
      }
      if (candidate.config?.hasApiKey || this.store.getSecretApiKey(botId)) return true;
      const rt = this.agentManager?.runtimeInfo || {};
      if (botId === 'claude') return Boolean(rt.hasAnthropicKey || rt.claudeCliPath);
      if (botId === 'gpt') return Boolean(rt.hasOpenAIKey || rt.openaiCliPath || rt.codexCliPath);
      if (botId === 'gemini') return Boolean(rt.hasGeminiKey || rt.geminiCliPath);
      if (botId === 'grok') return Boolean(rt.hasXaiKey || rt.grokCliPath);
      if (botId === 'muse') return Boolean(rt.hasMuseKey || (Array.isArray(rt.ollamaModels) && rt.ollamaModels.length > 0));
      return false;
    };

    if (resolvedTarget === 'openjarvis' || resolvedTarget === 'oj-react' || resolvedTarget === 'oj-research') {
      if (resolvedTarget === 'oj-research') {
        await this.openJarvis.ensureOnline();
        const start = Date.now();
        const research = await this.openJarvis.deepResearch({ query: effectivePrompt });
        const summaryText =
          research?.report ||
          research?.summary ||
          research?.answer ||
          (typeof research === 'string' ? research : JSON.stringify(research, null, 2));
        result = {
          botId: 'openjarvis',
          model: caps.openjarvis?.defaultModel || this.openJarvis?.status?.model || 'qwen3:0.6b',
          output: summaryText,
          transport: 'openjarvis-deep-research',
          isLocal: true,
          latencyMs: Math.max(1, Date.now() - start),
          tokensDelta: Math.max(60, Math.ceil((cleanPrompt.length + String(summaryText).length) / 4)),
          research,
          ts: new Date().toISOString(),
        };
      } else {
        result = await this.agentManager.dispatchOpenJarvis({
          prompt: effectivePrompt,
          agent: resolvedTarget === 'oj-react' ? 'react' : caps.openjarvis?.defaultAgent || 'simple',
          model: caps.openjarvis?.defaultModel || null,
          systemPrompt: effectiveSystemPrompt || '',
          capabilities: caps,
        });
      }
      this.recordCommandQueue({
        type: 'openjarvis',
        botId: resolvedTarget,
        router: decision.router,
        reason: decision.reason,
        prompt: cleanPrompt,
        status: 'completed',
        transport: result.transport,
        latencyMs: result.latencyMs,
        outputPreview: String(result.output || '').slice(0, 140),
      });
      this.appendAgentLog('muse', 'info', `[OpenJarvis · ${resolvedTarget.toUpperCase()}] ${result.transport} (${result.latencyMs}ms)`);
    } else if (resolvedTarget === 'asmoss' || resolvedTarget === 'cortex') {
      result = await this.agentManager.dispatchCortexOrAsmoss({
        target: resolvedTarget,
        prompt: effectivePrompt,
        systemPrompt: effectiveSystemPrompt || '',
        capabilities: caps,
      });

      const isOfflineStub =
        result?.transport === 'asmoss-shadow-adapter' || result?.transport === 'cortex-shadow-adapter';

      if (isOfflineStub && decision.router === 'J' && caps.router?.policy !== 'local-only') {
        const chain = Array.isArray(caps.router?.fallbackChain)
          ? caps.router.fallbackChain
          : ['claude', 'gemini', 'gpt', 'grok', 'muse'];
        const liveCandidate = chain.find(
          (id) => id !== 'asmoss' && id !== 'cortex' && id !== 'antigravity' && hasLiveBotRuntime(id)
        );
        if (liveCandidate) {
          try {
            const promptRes = await this.promptBot(liveCandidate, {
              prompt: effectivePrompt,
              mode,
              systemPrompt: effectiveSystemPrompt,
            });
            result = promptRes.result;
            bot = promptRes.bot;
            resolvedTarget = liveCandidate;
            decision.target = liveCandidate;
            decision.isLocal = false;
            decision.backend = liveCandidate === 'claude' ? 'claude-code' : liveCandidate;
            decision.model = bot?.model || decision.model;
            decision.reason = `ASMOSS local daemon offline -> auto-escalated to ${liveCandidate.toUpperCase()}`;
          } catch {
            // Keep ASMOSS adapter result if live fallback fails
          }
        }
      }

      if (resolvedTarget === 'openjarvis' || resolvedTarget === 'oj-react' || resolvedTarget === 'oj-research') {
      if (resolvedTarget === 'oj-research') {
        await this.openJarvis.ensureOnline();
        const start = Date.now();
        const research = await this.openJarvis.deepResearch({ query: effectivePrompt });
        const summaryText =
          research?.report ||
          research?.summary ||
          research?.answer ||
          (typeof research === 'string' ? research : JSON.stringify(research, null, 2));
        result = {
          botId: 'openjarvis',
          model: caps.openjarvis?.defaultModel || this.openJarvis?.status?.model || 'qwen3:0.6b',
          output: summaryText,
          transport: 'openjarvis-deep-research',
          isLocal: true,
          latencyMs: Math.max(1, Date.now() - start),
          tokensDelta: Math.max(60, Math.ceil((cleanPrompt.length + String(summaryText).length) / 4)),
          research,
          ts: new Date().toISOString(),
        };
      } else {
        result = await this.agentManager.dispatchOpenJarvis({
          prompt: effectivePrompt,
          agent: resolvedTarget === 'oj-react' ? 'react' : caps.openjarvis?.defaultAgent || 'simple',
          model: caps.openjarvis?.defaultModel || null,
          systemPrompt: effectiveSystemPrompt || '',
          capabilities: caps,
        });
      }
      this.recordCommandQueue({
        type: 'openjarvis',
        botId: resolvedTarget,
        router: decision.router,
        reason: decision.reason,
        prompt: cleanPrompt,
        status: 'completed',
        transport: result.transport,
        latencyMs: result.latencyMs,
        outputPreview: String(result.output || '').slice(0, 140),
      });
      this.appendAgentLog('muse', 'info', `[OpenJarvis · ${resolvedTarget.toUpperCase()}] ${result.transport} (${result.latencyMs}ms)`);
    } else if (resolvedTarget === 'asmoss' || resolvedTarget === 'cortex') {
        this.recordCommandQueue({
          type: 'router',
          botId: resolvedTarget,
          router: decision.router,
          reason: decision.reason,
          prompt: cleanPrompt,
          status: 'completed',
          transport: result.transport,
          latencyMs: result.latencyMs,
          outputPreview: result.output.slice(0, 140),
        });
        this.appendAgentLog('muse', 'info', `[J -> ${resolvedTarget.toUpperCase()}] ${decision.reason}`);
      }
    } else {
      const promptRes = await this.promptBot(resolvedTarget, {
        prompt: effectivePrompt,
        mode,
        systemPrompt: effectiveSystemPrompt,
      });
      result = promptRes.result;
      bot = promptRes.bot;
    }

    // Update J router telemetry & cost savings
    const stats = caps.router.stats || {};
    const tokDelta = Number(result?.tokensDelta) || 50;
    stats.totalRouted = (Number(stats.totalRouted) || 0) + 1;
    if (decision.isLocal) {
      stats.localRouted = (Number(stats.localRouted) || 0) + 1;
      stats.tokensSavedLocally = (Number(stats.tokensSavedLocally) || 0) + tokDelta;
      // ~$0.009 per 1k tokens blended cloud savings estimate
      stats.estimatedUsdSaved = Number(
        ((Number(stats.estimatedUsdSaved) || 0) + (tokDelta / 1000) * 0.009).toFixed(4)
      );
    } else {
      stats.cloudRouted = (Number(stats.cloudRouted) || 0) + 1;
    }
    stats.lastDecision = decision;
    const confidence = estimateResponseConfidence({ output: result?.output, prompt: cleanPrompt });
    decision.confidence = confidence;
    this.banditRouter?.recordOutcome({
      prompt: cleanPrompt,
      armId: resolvedTarget,
      success: true,
      latencyMs: result?.latencyMs || 100,
      quality: confidence,
    });
    this.ledger?.append('router_dispatch', {
      router: decision.router,
      policy: decision.policy,
      target: resolvedTarget,
      isLocal: Boolean(decision.isLocal),
      confidence,
      tokensDelta: tokDelta,
    });
    stats.history = [
      {
        ...decision,
        tokensDelta: tokDelta,
        transport: result.transport,
        latencyMs: result.latencyMs,
        promptPreview: cleanPrompt.slice(0, 80),
      },
      ...(Array.isArray(stats.history) ? stats.history : []),
    ].slice(0, 20);
    caps.router.stats = stats;
    this.state.capabilities = caps;

    let obsidianSaved = null;
    if (caps.obsidian?.enabled && caps.obsidian?.autoSaveOutputs && caps.obsidian?.vaultPath && result?.output) {
      try {
        obsidianSaved = saveObsidianNote(caps.obsidian.vaultPath, {
          folder: caps.obsidian.outputFolder || 'SHADOW-OS',
          title: `SHADOW-${new Date().toISOString().slice(0, 10)}`,
          append: true,
          tags: ['shadow-os', resolvedTarget],
          content: `### Prompt (${resolvedTarget.toUpperCase()} · ${result.transport})\n${cleanPrompt}\n\n**Response:**\n${result.output}`,
        });
      } catch {
        // Do not fail prompt dispatch if auto-save vault directory isn't writable
      }
    }

    this.persist({ skipRunCheckpoints: true });
    return {
      decision,
      result,
      bot,
      obsidianSaved,
      state: this.getPublicState(),
    };
  }

  scanObsidian(query = '', limit = 40) {
    const caps = this.getCapabilities();
    return scanObsidianVault(caps.obsidian?.vaultPath, { query, limit });
  }

  readObsidian(notePath) {
    const caps = this.getCapabilities();
    return readObsidianNote(caps.obsidian?.vaultPath, notePath);
  }

  saveObsidian(payload = {}) {
    const caps = this.getCapabilities();
    const res = saveObsidianNote(payload.vaultPath || caps.obsidian?.vaultPath, {
      folder: payload.folder ?? caps.obsidian?.outputFolder ?? 'SHADOW-OS',
      title: payload.title,
      content: payload.content,
      append: Boolean(payload.append),
      tags: payload.tags,
    });
    this.agentManager.runtimeInfo.obsidianVaultExists = true;
    return res;
  }

  analyzeTaskDag(nodes) {
    const analysis = analyzeDag(nodes);
    this.lastDagAnalysis = analysis;
    this.ledger?.append('dag_analyzed', {
      nodeCount: analysis.nodeCount,
      edgeCount: analysis.edgeCount,
      criticalPath: analysis.criticalPath,
      speedup: analysis.theoreticalSpeedup,
    });
    return analysis;
  }

  async executeTaskDag({ nodes = [], maxConcurrency = 4 } = {}) {
    const out = await executeDag(
      nodes,
      async (node, depOutputs) => {
        const botId = node.botId || 'claude';
        const depCtx = Object.entries(depOutputs)
          .filter(([, v]) => v !== null && v !== undefined)
          .map(([k, v]) => `[${k}]: ${typeof v === 'string' ? v : JSON.stringify(v)}`)
          .join('\n');
        const promptText = depCtx
          ? `${node.prompt || node.title || node.id}\n\nUpstream context:\n${depCtx}`
          : String(node.prompt || node.title || node.id);
        const res = await this.promptBot(botId, { prompt: promptText });
        return res.result?.output || '';
      },
      { maxConcurrency }
    );
    this.lastDagAnalysis = out.analysis;
    this.ledger?.append('dag_executed', {
      nodeCount: out.analysis.nodeCount,
      criticalDurationMs: out.analysis.criticalDurationMs,
      speedup: out.analysis.theoreticalSpeedup,
    });
    this.persist({ skipRunCheckpoints: true });
    return out;
  }

  packContext({ items = [], maxTokens = 4096 } = {}) {
    return packContextBudget({ items, maxTokens });
  }
}
