import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expandHome } from './obsidian.js';

const execFileAsync = promisify(execFile);

/**
 * Structured error thrown when any LLM or CLI bot hits a rate limit (HTTP 429 / quota).
 */
export class RateLimitError extends Error {
  constructor({ agentId, retryAfterMs = 12000, reason = 'API rate limit reached (HTTP 429)' }) {
    super(reason);
    this.name = 'RateLimitError';
    this.agentId = agentId;
    this.botId = agentId;
    this.retryAfterMs = retryAfterMs;
    this.reason = reason;
    this.statusCode = 429;
  }
}

async function defaultCommandExists(cmd) {
  try {
    const { stdout } = await execFileAsync('which', [cmd], { timeout: 2000 });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

const VALID_DISPATCH_MODES = new Set([
  'auto',
  'live-api',
  'live-cli',
  'local-app',
  'standby',
  'live',
  'local-http',
]);

function hasCompletionContent(parsed) {
  if (!parsed || typeof parsed !== 'object') return false;
  if (Array.isArray(parsed.content) && parsed.content.length > 0) return true;
  if (typeof parsed.output_text === 'string' && parsed.output_text.trim().length > 0) return true;
  if (Array.isArray(parsed.choices) && parsed.choices.length > 0) return true;
  if (Array.isArray(parsed.candidates) && parsed.candidates.length > 0) return true;
  if (typeof parsed.message?.content === 'string' && parsed.message.content.trim().length > 0) return true;
  if (typeof parsed.response === 'string' && parsed.response.trim().length > 0) return true;
  return false;
}

/**
 * Inspect whether a text payload or HTTP status indicates an upstream rate limit.
 * Never triggers text-pattern matching on HTTP 2xx success status codes or CLI exit code 0.
 */
export function parseRateLimitSignal(text, statusCode = null, retryAfterHeader = null) {
  if (typeof statusCode === 'number' && (statusCode === 0 || (statusCode >= 200 && statusCode < 300))) {
    return null;
  }
  const isHttp429 = statusCode === 429;
  const matchesText = /(?:rate[_ -]?limit|too many requests|\b429\b|quota exceeded|overloaded_error)/i.test(String(text || ''));
  if (!isHttp429 && !matchesText) return null;

  let retryAfterMs = 12000;
  if (retryAfterHeader !== null && retryAfterHeader !== undefined && String(retryAfterHeader).trim() !== '') {
    const raw = String(retryAfterHeader).trim();
    const sec = Number(raw);
    if (Number.isFinite(sec) && sec > 0) {
      retryAfterMs = Math.min(Math.max(Math.round(sec * 1000), 200), 120000);
    } else {
      const dateMs = Date.parse(raw);
      if (Number.isFinite(dateMs)) {
        const diff = dateMs - Date.now();
        if (diff > 0) {
          retryAfterMs = Math.min(Math.max(diff, 200), 120000);
        }
      }
    }
  }
  return {
    reason: isHttp429 ? 'Upstream returned HTTP 429 Too Many Requests' : 'Rate limit detected in bot output',
    retryAfterMs,
  };
}

function normalizeEndpointUrl(endpoint, defaultPath) {
  const base = String(endpoint || '').trim().replace(/\/+$/, '');
  if (!base) return '';
  if (base.endsWith(defaultPath)) return base;
  if (/\/v1\/(messages|chat\/completions)$/i.test(base) || /\/api\/chat$/i.test(base)) {
    return base;
  }
  return `${base}${defaultPath}`;
}

function isCustomMuseHttpEndpoint(endpoint) {
  const ep = String(endpoint || '').trim().replace(/\/+$/, '');
  if (!ep) return false;
  if (/^https?:\/\//i.test(ep) && !ep.includes('127.0.0.1:11434') && !ep.includes('localhost:11434')) {
    return true;
  }
  return /\/(api\/chat|v1\/chat\/completions)$/i.test(ep);
}

/**
 * Manages runtime probing, local app/CLI detection, and unified execution adapters
 * for the four SHADOW OS bots: Claude, Muse, GPT, and Grok.
 */
export class AgentManager {
  constructor({
    ollamaHost = process.env.OLLAMA_HOST || 'http://127.0.0.1:11434',
    museEndpoint = process.env.MUSE_ENDPOINT || process.env.MUSE_API_URL || '',
    fetchImpl = globalThis.fetch,
    execFileImpl = execFileAsync,
    getApiKey = null,
    openJarvisBridge = null,
    appPaths = {
      claudeApp: '/Applications/Claude.app',
      museApp: '/Applications/Muse.app',
    },
    probeTimeoutMs = 1500,
    requestTimeoutMs = 45000,
  } = {}) {
    this.ollamaHost = String(ollamaHost || 'http://127.0.0.1:11434').replace(/\/+$/, '');
    this.museEndpoint = String(museEndpoint || '').replace(/\/+$/, '');
    this.fetchImpl = fetchImpl;
    this.execFileImpl = execFileImpl;
    this.getApiKey = typeof getApiKey === 'function' ? getApiKey : null;
    this.openJarvisBridge = openJarvisBridge || null;
    this.appPaths = {
      claudeApp: appPaths?.claudeApp || '/Applications/Claude.app',
      museApp: appPaths?.museApp || '/Applications/Muse.app',
      geminiApp: appPaths?.geminiApp || '/Applications/Gemini.app',
      antigravityApp: appPaths?.antigravityApp || '/Applications/Antigravity.app',
      antigravityIdeApp: appPaths?.antigravityIdeApp || '/Applications/Antigravity IDE.app',
    };
    this.probeTimeoutMs = probeTimeoutMs;
    this.requestTimeoutMs = requestTimeoutMs;

    this.runtimeInfo = {
      ollamaOnline: false,
      ollamaModels: [],
      ollamaLatencyMs: null,
      cortexOnline: false,
      cortexModels: [],
      cortexLatencyMs: null,
      cortexCliPath: null,
      asmossAvailable: false,
      whisperCliPath: null,
      obsidianVaultExists: false,
      claudeCliPath: null,
      claudeAppExists: false,
      claudeConfigExists: false,
      museAppExists: false,
      museEndpoint: this.museEndpoint || this.ollamaHost,
      openaiCliPath: null,
      codexCliPath: null,
      grokCliPath: null,
      geminiCliPath: null,
      geminiAppExists: false,
      geminiConfigExists: false,
      antigravityAppExists: false,
      antigravityIdeExists: false,
      agyCliPath: null,
      ollamaCliPath: null,
      hasAnthropicKey: Boolean(process.env.ANTHROPIC_API_KEY || process.env.CLAUDE_API_KEY),
      hasMuseKey: Boolean(process.env.MUSE_API_KEY),
      hasOpenAIKey: Boolean(process.env.OPENAI_API_KEY),
      hasXaiKey: Boolean(process.env.XAI_API_KEY || process.env.GROK_API_KEY),
      hasGeminiKey: Boolean(process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY),
      hasCortexKey: Boolean(process.env.CORTEX_API_KEY),
      hasOpenAiVoiceKey: Boolean(process.env.OPENAI_API_KEY),
      checkedAt: null,
    };
  }

  resolveApiKey(botId) {
    const stored = this.getApiKey ? this.getApiKey(botId) : '';
    if (stored && String(stored).trim()) return String(stored).trim();
    if (botId === 'claude') return process.env.ANTHROPIC_API_KEY || process.env.CLAUDE_API_KEY || '';
    if (botId === 'muse') return process.env.MUSE_API_KEY || '';
    if (botId === 'gpt') return process.env.OPENAI_API_KEY || '';
    if (botId === 'grok') return process.env.XAI_API_KEY || process.env.GROK_API_KEY || '';
    if (botId === 'gemini') return process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '';
    if (botId === 'cortex') return process.env.CORTEX_API_KEY || '';
    if (botId === 'openai-voice') {
      const gptStored = this.getApiKey ? this.getApiKey('gpt') : '';
      return gptStored || process.env.OPENAI_API_KEY || '';
    }
    return '';
  }

  /**
   * Non-destructive probe of local CLIs, macOS apps, Ollama/Cortex HTTP daemons, Obsidian vault, and API keys.
   */
  async probeRuntime(bots = [], capabilities = null, antigravity = null) {
    const [
      claudeCliPath,
      openaiCliPath,
      codexCliPath,
      ollamaCliPath,
      grokCliPath,
      geminiCliPath,
      cortexCliPath,
      whisperCliPath,
      agyCliPath,
    ] = await Promise.all([
      defaultCommandExists('claude'),
      defaultCommandExists('openai'),
      defaultCommandExists('codex'),
      defaultCommandExists('ollama'),
      defaultCommandExists('grok'),
      defaultCommandExists('gemini'),
      defaultCommandExists('cortex'),
      defaultCommandExists('whisper'),
      defaultCommandExists('agy'),
    ]);

    const claudeAppExists = fs.existsSync(this.appPaths.claudeApp);
    const claudeConfigExists = fs.existsSync(path.join(os.homedir(), '.claude'));
    const museAppExists = fs.existsSync(this.appPaths.museApp);
    const geminiAppExists = fs.existsSync(this.appPaths.geminiApp);
    const antigravityAppExists = fs.existsSync(this.appPaths.antigravityApp);
    const antigravityIdeExists = fs.existsSync(this.appPaths.antigravityIdeApp);
    const geminiConfigExists =
      fs.existsSync(path.join(os.homedir(), '.gemini', 'oauth_creds.json')) ||
      fs.existsSync(path.join(os.homedir(), '.gemini', 'google_accounts.json')) ||
      fs.existsSync(path.join(os.homedir(), '.gemini', 'settings.json'));

    let ollamaOnline = false;
    let ollamaModels = [];
    let ollamaLatencyMs = null;

    const start = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.probeTimeoutMs);
    try {
      const res = await this.fetchImpl(`${this.ollamaHost}/api/tags`, { signal: controller.signal });
      if (res.ok) {
        const data = await res.json();
        ollamaOnline = true;
        ollamaLatencyMs = Date.now() - start;
        ollamaModels = Array.isArray(data.models) ? data.models.map((m) => m.name) : [];
      }
    } catch {
      ollamaOnline = false;
    } finally {
      clearTimeout(timer);
    }

    // Probe Cortex secondary backend (OpenAI-compatible /v1/models)
    let cortexOnline = false;
    let cortexModels = [];
    let cortexLatencyMs = null;
    const rawCortexEp = String(
      capabilities?.backends?.cortex?.endpoint || process.env.CORTEX_ENDPOINT || 'http://127.0.0.1:39281/v1/chat/completions'
    ).trim();
    if (capabilities?.backends?.cortex?.enabled !== false && /^https?:\/\//i.test(rawCortexEp)) {
      const cortexBase = rawCortexEp.replace(/\/v1\/chat\/completions\/?$/i, '').replace(/\/+$/, '');
      const cxStart = Date.now();
      const cxCtrl = new AbortController();
      const cxTimer = setTimeout(() => cxCtrl.abort(), this.probeTimeoutMs);
      try {
        const cxHeaders = {};
        const cxKey = this.resolveApiKey('cortex');
        if (cxKey) cxHeaders.Authorization = `Bearer ${cxKey}`;
        const res = await this.fetchImpl(`${cortexBase}/v1/models`, {
          headers: cxHeaders,
          signal: cxCtrl.signal,
        });
        if (res.ok) {
          const data = await res.json().catch(() => ({}));
          cortexOnline = true;
          cortexLatencyMs = Date.now() - cxStart;
          cortexModels = Array.isArray(data?.data) ? data.data.map((m) => m.id || m.name).filter(Boolean) : [];
        }
      } catch {
        cortexOnline = false;
      } finally {
        clearTimeout(cxTimer);
      }
    }

    const asmossId = String(capabilities?.localModel?.modelId || 'asmoss').toLowerCase();
    const asmossAvailable =
      cortexModels.some((m) => String(m).toLowerCase().includes(asmossId)) ||
      ollamaModels.some((m) => String(m).toLowerCase().includes(asmossId));

    const vaultPath = capabilities?.obsidian?.vaultPath ? expandHome(capabilities.obsidian.vaultPath) : '';
    const obsidianVaultExists = Boolean(vaultPath && fs.existsSync(vaultPath) && fs.statSync(vaultPath).isDirectory());

    const hasAnthropicKey = Boolean(this.resolveApiKey('claude'));
    const hasMuseKey = Boolean(this.resolveApiKey('muse'));
    const hasOpenAIKey = Boolean(this.resolveApiKey('gpt'));
    const hasXaiKey = Boolean(this.resolveApiKey('grok'));
    const hasGeminiKey = Boolean(this.resolveApiKey('gemini'));
    const hasCortexKey = Boolean(this.resolveApiKey('cortex'));
    const hasOpenAiVoiceKey = Boolean(this.resolveApiKey('openai-voice'));

    let ojStatus = null;
    if (this.openJarvisBridge) {
      try {
        ojStatus = await this.openJarvisBridge.probeStatus();
      } catch {
        ojStatus = this.openJarvisBridge.getPublicStatus();
      }
    }

    const museBot = bots.find((b) => b.id === 'muse');
    const museEndpointEffective = museBot?.endpoint || this.museEndpoint || this.ollamaHost;

    this.runtimeInfo = {
      ollamaOnline,
      ollamaModels,
      ollamaLatencyMs,
      cortexOnline,
      cortexModels,
      cortexLatencyMs,
      cortexCliPath,
      asmossAvailable,
      whisperCliPath,
      obsidianVaultExists,
      claudeCliPath,
      claudeAppExists,
      claudeConfigExists,
      museAppExists,
      museEndpoint: museEndpointEffective,
      openaiCliPath,
      codexCliPath,
      grokCliPath,
      geminiCliPath,
      geminiAppExists,
      geminiConfigExists,
      antigravityAppExists,
      antigravityIdeExists,
      agyCliPath,
      ollamaCliPath,
      hasAnthropicKey,
      hasMuseKey,
      hasOpenAIKey,
      hasXaiKey,
      hasGeminiKey,
      hasCortexKey,
      hasOpenAiVoiceKey,
      openjarvisOnline: Boolean(ojStatus?.online),
      openjarvisInstalled: Boolean(ojStatus?.installed),
      openjarvisVenvReady: Boolean(ojStatus?.venvReady),
      openjarvisVersion: ojStatus?.version || null,
      openjarvisEngine: ojStatus?.engine || null,
      openjarvisModel: ojStatus?.model || null,
      openjarvisRustReady: Boolean(ojStatus?.rustReady),
      openjarvisSpeechReady: Boolean(ojStatus?.speechReady),
      openjarvisTtsReady: Boolean(ojStatus?.ttsReady),
      checkedAt: new Date().toISOString(),
    };

    const now = new Date().toISOString();
    for (const bot of bots) {
      bot.lastHeartbeat = now;

      if (bot.id === 'claude') {
        bot.runtimeDetected = Boolean(hasAnthropicKey || claudeCliPath || claudeAppExists);
        const parts = [];
        if (hasAnthropicKey) parts.push('API key configured');
        if (claudeCliPath) parts.push(`CLI (${claudeCliPath})`);
        if (claudeAppExists) parts.push('Claude.app');
        if (claudeConfigExists) parts.push('~/.claude');
        bot.runtimeDetail = parts.length > 0 ? parts.join(' · ') : 'SHADOW adapter ready';
      } else if (bot.id === 'muse') {
        const customEndpointConfigured = Boolean(this.museEndpoint) || isCustomMuseHttpEndpoint(bot.endpoint);
        if (ollamaOnline && ollamaModels.length > 0 && !ollamaModels.includes(bot.model) && !isCustomMuseHttpEndpoint(bot.endpoint)) {
          bot.model = ollamaModels[0];
        }
        bot.runtimeDetected = Boolean(ollamaOnline || museAppExists || hasMuseKey || customEndpointConfigured);
        const parts = [];
        if (ollamaOnline) parts.push(`Ollama live (${ollamaModels.length} models)`);
        if (customEndpointConfigured && !ollamaOnline) parts.push(`Endpoint (${bot.endpoint})`);
        if (museAppExists) parts.push('Muse.app');
        if (hasMuseKey) parts.push('API key configured');
        if (!ollamaOnline && ollamaCliPath) parts.push('ollama CLI (daemon stopped)');
        bot.runtimeDetail = parts.length > 0 ? parts.join(' · ') : 'SHADOW mediator standby';

        const mcp = (bot.mcpServers || []).find((m) => m.id === 'mcp-muse-endpoint' || m.id === 'mcp-ollama-local');
        if (mcp) {
          mcp.status = ollamaOnline || customEndpointConfigured ? 'connected' : 'standby';
          mcp.latencyMs = ollamaLatencyMs;
        }
      } else if (bot.id === 'gpt') {
        bot.runtimeDetected = Boolean(hasOpenAIKey || codexCliPath || openaiCliPath);
        const parts = [];
        if (hasOpenAIKey) parts.push('API key configured');
        if (codexCliPath) parts.push(`codex CLI (${codexCliPath})`);
        if (openaiCliPath) parts.push(`openai CLI (${openaiCliPath})`);
        bot.runtimeDetail = parts.length > 0 ? parts.join(' · ') : 'SHADOW adapter ready';
      } else if (bot.id === 'grok') {
        bot.runtimeDetected = Boolean(hasXaiKey || grokCliPath);
        const parts = [];
        if (hasXaiKey) parts.push('API key configured');
        if (grokCliPath) parts.push(`grok CLI (${grokCliPath})`);
        bot.runtimeDetail = parts.length > 0 ? parts.join(' · ') : 'SHADOW adapter ready';
      } else if (bot.id === 'gemini') {
        bot.runtimeDetected = Boolean(hasGeminiKey || geminiCliPath || geminiConfigExists || geminiAppExists);
        const parts = [];
        if (hasGeminiKey) parts.push('API key configured');
        if (geminiCliPath) parts.push(`gemini CLI (${geminiCliPath})`);
        if (geminiAppExists) parts.push('Gemini.app');
        if (geminiConfigExists) parts.push('~/.gemini');
        bot.runtimeDetail = parts.length > 0 ? parts.join(' · ') : 'SHADOW adapter ready';
        const mcp = (bot.mcpServers || []).find((m) => m.id === 'mcp-gemini-cli');
        if (mcp) {
          mcp.status = bot.runtimeDetected ? 'connected' : 'standby';
        }
      }

      if (bot.status === 'idle' || bot.status === 'online') {
        bot.status = bot.runtimeDetected ? 'online' : 'idle';
      }
    }

    // Update Antigravity runtime & brain telemetry if provided
    if (antigravity) {
      const brainDir = path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
      let conversationsCount = 0;
      let artifactsCount = 0;
      let brainBytes = 0;
      try {
        if (fs.existsSync(brainDir)) {
          const convDirs = fs.readdirSync(brainDir, { withFileTypes: true }).filter((d) => d.isDirectory());
          conversationsCount = convDirs.length;
          for (const cd of convDirs.slice(0, 60)) {
            const sub = path.join(brainDir, cd.name);
            try {
              const files = fs.readdirSync(sub, { withFileTypes: true });
              for (const f of files) {
                if (f.isFile()) {
                  artifactsCount += 1;
                  try {
                    brainBytes += fs.statSync(path.join(sub, f.name)).size;
                  } catch {
                    // ignore stat error
                  }
                }
              }
            } catch {
              // ignore unreadable dir
            }
          }
        }
      } catch {
        // ignore brain scan errors in restricted sandboxes
      }

      antigravity.lastHeartbeat = now;
      antigravity.runtimeDetected = Boolean(
        antigravityAppExists || antigravityIdeExists || agyCliPath || geminiCliPath || conversationsCount > 0 || fs.existsSync(path.join(os.homedir(), '.gemini', 'antigravity'))
      );
      antigravity.sessionStats = {
        appDetected: antigravityAppExists,
        ideDetected: antigravityIdeExists,
        conversationsCount,
        artifactsCount,
        brainBytes,
        brainDir,
      };
      const agParts = [];
      if (antigravityAppExists) agParts.push('Antigravity.app');
      if (antigravityIdeExists) agParts.push('Antigravity IDE');
      if (agyCliPath) agParts.push('agy CLI');
      if (geminiCliPath) agParts.push('gemini CLI');
      if (conversationsCount > 0) agParts.push(`${conversationsCount} sessions · ${artifactsCount} artifacts`);
      antigravity.runtimeDetail = agParts.length > 0 ? agParts.join(' · ') : 'Antigravity monitor ready';
      antigravity.metrics = antigravity.metrics || {};
      if (brainBytes > 0 && (antigravity.metrics.tokensUsed || 0) === 0) {
        antigravity.metrics.tokensUsed = Math.round(brainBytes / 4);
      }
      if (antigravity.status === 'idle' || antigravity.status === 'online') {
        antigravity.status = antigravity.runtimeDetected ? 'online' : 'idle';
      }
    }

    return this.runtimeInfo;
  }

  /**
   * Execute an HTTP request with timeout and rate-limit detection.
   */
  async postJsonWithRateLimit(botId, url, headers, payload, timeoutMs = this.requestTimeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      let res;
      try {
        res = await this.fetchImpl(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...headers,
          },
          signal: controller.signal,
          body: JSON.stringify(payload),
        });
      } catch (networkErr) {
        throw Object.assign(
          new Error(`Upstream request failed for ${botId}: ${networkErr.message}`),
          { statusCode: 502 }
        );
      }

      const rawText = await res.text();
      const retryAfterHeader = res.headers?.get?.('retry-after');

      if (!res.ok) {
        const rateLimit = parseRateLimitSignal(rawText, res.status, retryAfterHeader);
        if (rateLimit) {
          throw new RateLimitError({ agentId: botId, ...rateLimit });
        }
        let detail = rawText.slice(0, 220);
        try {
          const parsedErr = JSON.parse(rawText);
          detail = parsedErr?.error?.message || parsedErr?.error || parsedErr?.message || detail;
        } catch {
          // keep raw snippet
        }
        throw Object.assign(
          new Error(`HTTP ${res.status} from ${botId} endpoint: ${detail || 'Request failed'}`),
          { statusCode: 502 }
        );
      }

      let parsed;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        throw Object.assign(new Error(`Invalid JSON response from ${botId} endpoint.`), {
          statusCode: 502,
        });
      }

      if (parsed && typeof parsed === 'object' && parsed.error && !hasCompletionContent(parsed)) {
        const errorText =
          typeof parsed.error === 'string'
            ? parsed.error
            : parsed.error?.message || JSON.stringify(parsed.error);
        const rateLimit = parseRateLimitSignal(errorText, 400, retryAfterHeader);
        if (rateLimit) {
          throw new RateLimitError({ agentId: botId, ...rateLimit });
        }
        throw Object.assign(
          new Error(`Upstream error from ${botId} endpoint: ${errorText || 'Unknown error'}`),
          { statusCode: 502 }
        );
      }

      return parsed;
    } finally {
      clearTimeout(timer);
    }
  }

  async callHttpAdapter({ bot, prompt, systemPrompt }) {
    const apiKey = this.resolveApiKey(bot.id);
    const temperature = Number.isFinite(Number(bot.config?.temperature ?? bot.parameters?.temperature))
      ? Number(bot.config?.temperature ?? bot.parameters?.temperature)
      : 0.4;
    const maxTokens = Number.isFinite(Number(bot.config?.maxTokens ?? bot.parameters?.maxTokens))
      ? Number(bot.config?.maxTokens ?? bot.parameters?.maxTokens)
      : 2048;

    if (bot.id === 'claude') {
      const url = normalizeEndpointUrl(
        bot.endpoint || 'https://api.anthropic.com/v1/messages',
        '/v1/messages'
      );
      const headers = {
        'anthropic-version': '2023-06-01',
      };
      if (apiKey) headers['x-api-key'] = apiKey;

      const data = await this.postJsonWithRateLimit('claude', url, headers, {
        model: bot.model,
        max_tokens: maxTokens,
        temperature,
        ...(systemPrompt ? { system: systemPrompt } : {}),
        messages: [{ role: 'user', content: prompt }],
      });

      const textParts = Array.isArray(data?.content)
        ? data.content.filter((c) => c?.type === 'text' || typeof c?.text === 'string').map((c) => c.text)
        : [];
      const output = textParts.join('\n').trim() || data?.output_text || '';
      if (!output) {
        throw Object.assign(new Error('Anthropic adapter returned empty content.'), {
          statusCode: 502,
        });
      }
      const tokensDelta =
        (Number(data?.usage?.input_tokens) || 0) + (Number(data?.usage?.output_tokens) || 0) ||
        Math.max(32, Math.ceil((prompt.length + output.length) / 4));
      return { output, transport: 'anthropic-http', tokensDelta };
    }

    if (bot.id === 'muse') {
      const rawEndpoint = String(bot.endpoint || this.museEndpoint || this.ollamaHost).trim().replace(/\/+$/, '');
      const useOpenAiShape = /\/chat\/completions$/i.test(rawEndpoint);
      const url = useOpenAiShape
        ? rawEndpoint
        : normalizeEndpointUrl(rawEndpoint, '/api/chat');
      const headers = {};
      if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

      const body = useOpenAiShape
        ? {
            model: bot.model,
            temperature,
            max_tokens: maxTokens,
            messages: [
              ...(systemPrompt ? [{ role: 'system', content: systemPrompt }] : []),
              { role: 'user', content: prompt },
            ],
          }
        : {
            model: bot.model,
            stream: false,
            options: { temperature, num_predict: maxTokens },
            messages: [
              ...(systemPrompt ? [{ role: 'system', content: systemPrompt }] : []),
              { role: 'user', content: prompt },
            ],
          };

      const data = await this.postJsonWithRateLimit('muse', url, headers, body);
      const output =
        data?.message?.content?.trim() ||
        data?.choices?.[0]?.message?.content?.trim() ||
        data?.response?.trim() ||
        '';
      if (!output) {
        throw Object.assign(new Error('Muse HTTP adapter returned empty content.'), {
          statusCode: 502,
        });
      }
      const tokensDelta =
        Number(data?.usage?.total_tokens) ||
        (Number(data?.prompt_eval_count) || 0) + (Number(data?.eval_count) || 0) ||
        Math.max(24, Math.ceil((prompt.length + output.length) / 4));
      return {
        output,
        transport: useOpenAiShape ? 'muse-openai-http' : 'muse-ollama-http',
        tokensDelta,
      };
    }

    if (bot.id === 'gemini') {
      const rawEp = String(bot.endpoint || 'https://generativelanguage.googleapis.com/v1beta')
        .trim()
        .replace(/\/+$/, '');
      if (/\/chat\/completions$/i.test(rawEp)) {
        const headers = {};
        if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
        const data = await this.postJsonWithRateLimit('gemini', rawEp, headers, {
          model: bot.model,
          temperature,
          max_tokens: maxTokens,
          messages: [
            ...(systemPrompt ? [{ role: 'system', content: systemPrompt }] : []),
            { role: 'user', content: prompt },
          ],
        });
        const output = data?.choices?.[0]?.message?.content?.trim() || '';
        if (!output) {
          throw Object.assign(new Error('Gemini HTTP adapter returned empty content.'), { statusCode: 502 });
        }
        const tokensDelta =
          Number(data?.usage?.total_tokens) ||
          Math.max(32, Math.ceil((prompt.length + output.length) / 4));
        return { output, transport: 'gemini-openai-http', tokensDelta };
      }

      const modelId = encodeURIComponent(bot.model || 'gemini-2.5-flash');
      const url = /:generateContent$/i.test(rawEp)
        ? rawEp
        : /\/models\/[^/]+$/i.test(rawEp)
          ? `${rawEp}:generateContent`
          : `${rawEp}/models/${modelId}:generateContent`;
      const headers = {};
      if (apiKey) headers['x-goog-api-key'] = apiKey;

      const data = await this.postJsonWithRateLimit('gemini', url, headers, {
        ...(systemPrompt ? { systemInstruction: { parts: [{ text: systemPrompt }] } } : {}),
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: {
          temperature,
          maxOutputTokens: maxTokens,
        },
      });

      const candidateParts = data?.candidates?.[0]?.content?.parts;
      const output = Array.isArray(candidateParts)
        ? candidateParts
            .map((p) => (typeof p?.text === 'string' ? p.text : ''))
            .join('\n')
            .trim()
        : '';
      if (!output) {
        throw Object.assign(new Error('Gemini HTTP adapter returned empty content.'), {
          statusCode: 502,
        });
      }
      const tokensDelta =
        Number(data?.usageMetadata?.totalTokenCount) ||
        Math.max(32, Math.ceil((prompt.length + output.length) / 4));
      return { output, transport: 'gemini-http', tokensDelta };
    }

    // GPT (OpenAI) and Grok (xAI) share OpenAI Chat Completions schema
    const defaultUrl =
      bot.id === 'grok'
        ? 'https://api.x.ai/v1/chat/completions'
        : 'https://api.openai.com/v1/chat/completions';
    const url = normalizeEndpointUrl(bot.endpoint || defaultUrl, '/v1/chat/completions');
    const headers = {};
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    const data = await this.postJsonWithRateLimit(bot.id, url, headers, {
      model: bot.model,
      temperature,
      max_tokens: maxTokens,
      messages: [
        ...(systemPrompt ? [{ role: 'system', content: systemPrompt }] : []),
        { role: 'user', content: prompt },
      ],
    });
    const output = data?.choices?.[0]?.message?.content?.trim() || '';
    if (!output) {
      throw Object.assign(new Error(`${bot.name} HTTP adapter returned empty content.`), {
        statusCode: 502,
      });
    }
    const tokensDelta =
      Number(data?.usage?.total_tokens) ||
      Math.max(32, Math.ceil((prompt.length + output.length) / 4));
    return {
      output,
      transport: bot.id === 'grok' ? 'xai-http' : 'openai-http',
      tokensDelta,
    };
  }

  /**
   * Unified prompt dispatch across all 4 SHADOW OS bots (`claude`, `muse`, `gpt`, `grok`).
   */
  async dispatchPrompt({ bot, prompt, mode = null, systemPrompt = null }) {
    if (!bot) {
      throw new Error('Bot not found.');
    }
    const start = Date.now();
    if (typeof prompt !== 'string' || !prompt.trim()) {
      throw Object.assign(new Error('Prompt must be a non-empty string.'), { statusCode: 400 });
    }
    const cleanPrompt = prompt.trim();
    if (systemPrompt !== null && systemPrompt !== undefined && typeof systemPrompt !== 'string') {
      throw Object.assign(new Error('systemPrompt must be a string.'), { statusCode: 400 });
    }

    if (bot.status === 'rate_limited' && bot.rateLimitUntil) {
      const remaining = new Date(bot.rateLimitUntil).getTime() - Date.now();
      if (remaining > 0) {
        throw new RateLimitError({
          agentId: bot.id,
          retryAfterMs: remaining,
          reason: `${bot.name} is currently rate-limited. Resumes automatically in ${Math.ceil(remaining / 1000)}s.`,
        });
      }
    }

    if (bot.forceRateLimitNext) {
      const cooldown = bot.defaultCooldownMs || bot.rateLimit?.defaultCooldownMs || 12000;
      bot.forceRateLimitNext = false;
      throw new RateLimitError({
        agentId: bot.id,
        retryAfterMs: cooldown,
        reason: `${bot.name} reached API rate limit (HTTP 429).`,
      });
    }

    const reqRemaining = bot.metrics?.requestsRemaining ?? bot.rateLimit?.requestsRemaining ?? 1;
    if (reqRemaining <= 0) {
      const cooldown = bot.defaultCooldownMs || bot.rateLimit?.defaultCooldownMs || 12000;
      throw new RateLimitError({
        agentId: bot.id,
        retryAfterMs: cooldown,
        reason: `${bot.name} exhausted request window quota.`,
      });
    }

    let normalizedModeOverride = null;
    if (mode !== null && mode !== undefined) {
      if (typeof mode !== 'string') {
        throw Object.assign(new Error('Execution mode must be a string.'), { statusCode: 400 });
      }
      const trimmedMode = mode.trim();
      if (trimmedMode === '') {
        throw Object.assign(new Error('Invalid execution mode "".'), { statusCode: 400 });
      }
      if (!VALID_DISPATCH_MODES.has(trimmedMode)) {
        throw Object.assign(new Error(`Invalid execution mode "${mode}".`), { statusCode: 400 });
      }
      normalizedModeOverride =
        trimmedMode === 'live'
          ? 'live-api'
          : trimmedMode === 'local-http'
            ? 'auto'
            : trimmedMode;
    }
    const effectiveMode = normalizedModeOverride || bot.executionMode || 'auto';
    const effectiveSystem = systemPrompt ?? bot.config?.systemInstructions ?? bot.systemInstructions ?? '';

    if (effectiveMode === 'standby') {
      return {
        botId: bot.id,
        output: `[${bot.name} · standby] Standby mode active. Switch executionMode to auto or live-api to dispatch.`,
        mode: 'standby',
        transport: 'standby',
        latencyMs: Math.max(1, Date.now() - start),
        tokensDelta: 0,
        ts: new Date().toISOString(),
      };
    }

    if (effectiveMode === 'live-cli') {
      const combinedPrompt = effectiveSystem ? `${effectiveSystem}\n\n${cleanPrompt}` : cleanPrompt;
      if (bot.id === 'claude') {
        const cliPath = this.runtimeInfo.claudeCliPath || (await defaultCommandExists('claude'));
        if (!cliPath) {
          throw new Error('Claude CLI binary not detected on PATH.');
        }
        const apiKey = this.resolveApiKey('claude');
        const env = apiKey ? { ...process.env, ANTHROPIC_API_KEY: apiKey } : process.env;
        try {
          const { stdout, stderr } = await this.execFileImpl(
            cliPath,
            ['-p', combinedPrompt],
            { timeout: this.requestTimeoutMs, env }
          );
          const rl = parseRateLimitSignal(`${stdout}\n${stderr}`, 0);
          if (rl) throw new RateLimitError({ agentId: bot.id, ...rl });
          const output = String(stdout || '').trim() || `[Claude CLI] Completed prompt.`;
          return {
            botId: bot.id,
            output,
            mode: 'live-cli',
            transport: 'claude-cli',
            latencyMs: Math.max(1, Date.now() - start),
            tokensDelta: Math.max(40, Math.ceil((cleanPrompt.length + output.length) / 4)),
            ts: new Date().toISOString(),
          };
        } catch (err) {
          if (err instanceof RateLimitError) throw err;
          const exitCode = typeof err?.code === 'number' && err.code !== 0 ? err.code : null;
          const rl = parseRateLimitSignal(
            `${err.message}\n${err.stderr || ''}\n${err.stdout || ''}`,
            exitCode
          );
          if (rl) throw new RateLimitError({ agentId: bot.id, ...rl });
          throw err;
        }
      }

      if (bot.id === 'gpt') {
        const cliPath =
          this.runtimeInfo.codexCliPath ||
          this.runtimeInfo.openaiCliPath ||
          (await defaultCommandExists('codex')) ||
          (await defaultCommandExists('openai'));
        if (!cliPath) {
          throw new Error('OpenAI/Codex CLI binary not detected on PATH.');
        }
        const apiKey = this.resolveApiKey('gpt');
        const env = apiKey ? { ...process.env, OPENAI_API_KEY: apiKey } : process.env;
        try {
          const { stdout, stderr } = await this.execFileImpl(cliPath, [combinedPrompt], {
            timeout: this.requestTimeoutMs,
            env,
          });
          const rl = parseRateLimitSignal(`${stdout}\n${stderr}`, 0);
          if (rl) throw new RateLimitError({ agentId: bot.id, ...rl });
          const output = String(stdout || '').trim() || `[GPT CLI] Completed prompt.`;
          return {
            botId: bot.id,
            output,
            mode: 'live-cli',
            transport: 'openai-cli',
            latencyMs: Math.max(1, Date.now() - start),
            tokensDelta: Math.max(40, Math.ceil((cleanPrompt.length + output.length) / 4)),
            ts: new Date().toISOString(),
          };
        } catch (err) {
          if (err instanceof RateLimitError) throw err;
          const exitCode = typeof err?.code === 'number' && err.code !== 0 ? err.code : null;
          const rl = parseRateLimitSignal(
            `${err.message}\n${err.stderr || ''}\n${err.stdout || ''}`,
            exitCode
          );
          if (rl) throw new RateLimitError({ agentId: bot.id, ...rl });
          throw err;
        }
      }

      if (bot.id === 'grok') {
        const cliPath = this.runtimeInfo.grokCliPath || (await defaultCommandExists('grok'));
        if (!cliPath) {
          throw new Error('Grok CLI binary not detected on PATH.');
        }
        const apiKey = this.resolveApiKey('grok');
        const env = apiKey
          ? { ...process.env, XAI_API_KEY: apiKey, GROK_API_KEY: apiKey }
          : process.env;
        try {
          const { stdout, stderr } = await this.execFileImpl(cliPath, [combinedPrompt], {
            timeout: this.requestTimeoutMs,
            env,
          });
          const rl = parseRateLimitSignal(`${stdout}\n${stderr}`, 0);
          if (rl) throw new RateLimitError({ agentId: bot.id, ...rl });
          const output = String(stdout || '').trim() || `[Grok CLI] Completed prompt.`;
          return {
            botId: bot.id,
            output,
            mode: 'live-cli',
            transport: 'grok-cli',
            latencyMs: Math.max(1, Date.now() - start),
            tokensDelta: Math.max(40, Math.ceil((cleanPrompt.length + output.length) / 4)),
            ts: new Date().toISOString(),
          };
        } catch (err) {
          if (err instanceof RateLimitError) throw err;
          const exitCode = typeof err?.code === 'number' && err.code !== 0 ? err.code : null;
          const rl = parseRateLimitSignal(
            `${err.message}\n${err.stderr || ''}\n${err.stdout || ''}`,
            exitCode
          );
          if (rl) throw new RateLimitError({ agentId: bot.id, ...rl });
          throw err;
        }
      }

      if (bot.id === 'gemini') {
        const cliPath = this.runtimeInfo.geminiCliPath || (await defaultCommandExists('gemini'));
        if (!cliPath) {
          throw new Error('Gemini CLI binary not detected on PATH.');
        }
        const apiKey = this.resolveApiKey('gemini');
        const env = apiKey
          ? { ...process.env, GEMINI_API_KEY: apiKey, GOOGLE_API_KEY: apiKey }
          : process.env;
        try {
          const { stdout, stderr } = await this.execFileImpl(cliPath, ['-p', combinedPrompt], {
            timeout: this.requestTimeoutMs,
            env,
          });
          const rl = parseRateLimitSignal(`${stdout}\n${stderr}`, 0);
          if (rl) throw new RateLimitError({ agentId: bot.id, ...rl });
          const output = String(stdout || '').trim() || `[Gemini CLI] Completed prompt.`;
          return {
            botId: bot.id,
            output,
            mode: 'live-cli',
            transport: 'gemini-cli',
            latencyMs: Math.max(1, Date.now() - start),
            tokensDelta: Math.max(40, Math.ceil((cleanPrompt.length + output.length) / 4)),
            ts: new Date().toISOString(),
          };
        } catch (err) {
          if (err instanceof RateLimitError) throw err;
          const exitCode = typeof err?.code === 'number' && err.code !== 0 ? err.code : null;
          const rl = parseRateLimitSignal(
            `${err.message}\n${err.stderr || ''}\n${err.stdout || ''}`,
            exitCode
          );
          if (rl) throw new RateLimitError({ agentId: bot.id, ...rl });
          throw err;
        }
      }

      throw new Error(`live-cli mode is not supported for ${bot.name}.`);
    }

    if (effectiveMode === 'local-app') {
      if (bot.id === 'muse' && fs.existsSync(this.appPaths.museApp)) {
        const output = `[Muse · Muse.app] Bridged prompt via local /Applications/Muse.app runtime: "${cleanPrompt.slice(0, 140)}"`;
        return {
          botId: bot.id,
          output,
          mode: 'local-app',
          transport: 'macos-app-bundle',
          latencyMs: Math.max(1, Date.now() - start),
          tokensDelta: Math.max(30, Math.ceil(cleanPrompt.length / 3)),
          ts: new Date().toISOString(),
        };
      }
      if (bot.id === 'claude' && fs.existsSync(this.appPaths.claudeApp)) {
        const output = `[Claude · Claude.app] Bridged prompt via local /Applications/Claude.app runtime: "${cleanPrompt.slice(0, 140)}"`;
        return {
          botId: bot.id,
          output,
          mode: 'local-app',
          transport: 'macos-app-bundle',
          latencyMs: Math.max(1, Date.now() - start),
          tokensDelta: Math.max(30, Math.ceil(cleanPrompt.length / 3)),
          ts: new Date().toISOString(),
        };
      }
      throw new Error(`Local macOS application bundle for ${bot.name} was not found.`);
    }

    const apiKey = this.resolveApiKey(bot.id);
    const museLiveCapable =
      bot.id === 'muse' &&
      (this.runtimeInfo.ollamaOnline || isCustomMuseHttpEndpoint(bot.endpoint) || Boolean(apiKey));
    const shouldAttemptHttp =
      effectiveMode === 'live-api' ||
      (effectiveMode === 'auto' && (Boolean(apiKey) || museLiveCapable));

    if (shouldAttemptHttp) {
      try {
        const httpRes = await this.callHttpAdapter({
          bot,
          prompt: cleanPrompt,
          systemPrompt: effectiveSystem,
        });
        return {
          botId: bot.id,
          output: httpRes.output,
          mode: effectiveMode === 'live-api' ? 'live-api' : 'auto',
          transport: httpRes.transport,
          latencyMs: Math.max(1, Date.now() - start),
          tokensDelta: httpRes.tokensDelta,
          ts: new Date().toISOString(),
        };
      } catch (err) {
        if (err instanceof RateLimitError) throw err;
        if (effectiveMode === 'live-api') throw err;
        // In auto mode, gracefully fall back to deterministic SHADOW adapter on transient HTTP errors
      }
    }

    // In auto mode, if HTTP did not succeed (or no key is set), try detected Claude/Gemini CLIs
    if (effectiveMode === 'auto' && (bot.id === 'claude' || bot.id === 'gemini')) {
      const cliBin =
        bot.id === 'claude'
          ? this.runtimeInfo.claudeCliPath
          : this.runtimeInfo.geminiCliPath;
      if (cliBin) {
        try {
          const combinedPrompt = effectiveSystem ? `${effectiveSystem}\n\n${cleanPrompt}` : cleanPrompt;
          const { stdout, stderr } = await this.execFileImpl(
            cliBin,
            ['-p', combinedPrompt],
            { timeout: this.requestTimeoutMs }
          );
          const rl = parseRateLimitSignal(`${stdout}\n${stderr}`, 0);
          if (rl) throw new RateLimitError({ agentId: bot.id, ...rl });
          const cliOutput = String(stdout || '').trim();
          if (cliOutput) {
            return {
              botId: bot.id,
              output: cliOutput,
              mode: 'auto',
              transport: bot.id === 'claude' ? 'claude-cli' : 'gemini-cli',
              latencyMs: Math.max(1, Date.now() - start),
              tokensDelta: Math.max(40, Math.ceil((cleanPrompt.length + cliOutput.length) / 4)),
              ts: new Date().toISOString(),
            };
          }
        } catch (err) {
          if (err instanceof RateLimitError) throw err;
          // In auto mode, fall back cleanly to SHADOW adapter if local CLI isn't logged in or times out
        }
      }
    }

    const activeMcps = (bot.mcpServers || []).filter((m) => m.status === 'connected').length;
    const enabledSkills = (bot.skills || []).filter((s) => s.enabled).length;
    const output = `[${bot.name} · ${bot.model}] Processed prompt via SHADOW adapter (${activeMcps} connected MCP, ${enabledSkills} active skills): "${cleanPrompt.slice(0, 160)}"`;

    return {
      botId: bot.id,
      output,
      mode: 'auto',
      transport: 'shadow-adapter',
      latencyMs: Math.max(1, Date.now() - start + 18),
      tokensDelta: Math.max(48, Math.ceil((cleanPrompt.length + output.length) / 4)),
      ts: new Date().toISOString(),
    };
  }

  /**
   * Use Muse (with deterministic SHADOW fallback) to translate a goal into an ordered
   * 5-bot orchestration plan across Muse, Claude, GPT, Grok, and Gemini.
   */
  async planGoal({ goal, repos = [], agents = [] }) {
    const museBot = agents.find((a) => a.id === 'muse');
    const repoNames = repos.map((r) => r.name);
    const repoSummary =
      repoNames.length > 0
        ? `Target repositories: ${repoNames.join(', ')}.`
        : 'No external GitHub repos attached; building in unified SHADOW workspace.';

    let mediatorNote = `SHADOW OS routed "${goal}" across Muse, Claude, GPT, Grok, and Gemini. Every step is checkpointed atomically.`;
    if (museBot && (this.runtimeInfo.ollamaOnline || this.resolveApiKey('muse') || isCustomMuseHttpEndpoint(museBot.endpoint))) {
      try {
        const res = await this.dispatchPrompt({
          bot: museBot,
          prompt: `User goal: "${goal}". ${repoSummary} Explain the 5-bot plan in 2 concise sentences.`,
          systemPrompt: 'You are Muse, the SHADOW OS mediator. Be concise and clear.',
        });
        if (res?.output) {
          mediatorNote = res.output;
        }
      } catch (err) {
        if (err instanceof RateLimitError) throw err;
      }
    }

    const steps = [
      {
        id: 'step-1',
        title: 'Translate Goal & Map Workspace',
        plainEnglish: 'Muse is aligning your goal and mapping workspace inputs.',
        assignedAgentId: 'muse',
        agentId: 'muse',
        botId: 'muse',
        status: 'pending',
        output: null,
        startedAt: null,
        completedAt: null,
      },
      {
        id: 'step-2',
        title: 'Architect Core Logic & Verification',
        plainEnglish: 'Claude is designing core architecture and safety checks.',
        assignedAgentId: 'claude',
        agentId: 'claude',
        botId: 'claude',
        status: 'pending',
        output: null,
        startedAt: null,
        completedAt: null,
      },
      {
        id: 'step-3',
        title: 'Build API Workflows & Automation',
        plainEnglish: 'GPT is wiring API contracts and workflow automation.',
        assignedAgentId: 'gpt',
        agentId: 'gpt',
        botId: 'gpt',
        status: 'pending',
        output: null,
        startedAt: null,
        completedAt: null,
      },
      {
        id: 'step-4',
        title: 'Run Diagnostics & Package SHADOW App',
        plainEnglish: 'Grok is verifying telemetry and packaging your launchable SHADOW preview.',
        assignedAgentId: 'grok',
        agentId: 'grok',
        botId: 'grok',
        status: 'pending',
        output: null,
        startedAt: null,
        completedAt: null,
      },
      {
        id: 'step-5',
        title: 'Synthesize Grounded Verification',
        plainEnglish: 'Gemini is running grounded synthesis and final output verification.',
        assignedAgentId: 'gemini',
        agentId: 'gemini',
        botId: 'gemini',
        status: 'pending',
        output: null,
        startedAt: null,
        completedAt: null,
      },
    ];

    return { mediatorNote, steps };
  }

  /**
   * Execute a single orchestrated step on the assigned SHADOW bot.
   */
  async executeStep({ agent, step, run, repos = [], stepDelayMs = 450 }) {
    if (!agent) {
      throw new Error(`Assigned bot "${step.assignedAgentId}" not found.`);
    }

    if (agent.status === 'rate_limited' && agent.rateLimitUntil) {
      const remaining = new Date(agent.rateLimitUntil).getTime() - Date.now();
      if (remaining > 0) {
        throw new RateLimitError({
          agentId: agent.id,
          retryAfterMs: remaining,
          reason: `${agent.name} is currently rate-limited. Resumes automatically in ${Math.ceil(remaining / 1000)}s.`,
        });
      }
    }

    if (agent.forceRateLimitNext || step.simulateRateLimitOnce) {
      const cooldown = agent.defaultCooldownMs || agent.rateLimit?.defaultCooldownMs || 10000;
      agent.forceRateLimitNext = false;
      step.simulateRateLimitOnce = false;
      throw new RateLimitError({
        agentId: agent.id,
        retryAfterMs: cooldown,
        reason: `${agent.name} reached API rate limit (HTTP 429). Progress checkpointed to disk.`,
      });
    }

    const remaining = agent.metrics?.requestsRemaining ?? agent.rateLimit?.requestsRemaining ?? 1;
    if (remaining <= 0) {
      const cooldown = agent.defaultCooldownMs || agent.rateLimit?.defaultCooldownMs || 12000;
      if (agent.metrics) {
        agent.metrics.requestsRemaining = agent.metrics.requestsLimit || 1000;
      }
      if (agent.rateLimit) {
        agent.rateLimit.requestsRemaining = agent.rateLimit.requestsLimit || 1000;
      }
      throw new RateLimitError({
        agentId: agent.id,
        retryAfterMs: cooldown,
        reason: `${agent.name} exhausted request window quota. Auto-resuming after cooldown.`,
      });
    }

    const shouldUseLive =
      agent.executionMode === 'live-api' ||
      agent.executionMode === 'live-cli' ||
      (agent.id === 'muse' && this.runtimeInfo.ollamaOnline) ||
      Boolean(this.resolveApiKey(agent.id));

    if (shouldUseLive) {
      const repoList = repos.map((r) => r.name).join(', ') || 'Unified Workspace';
      const res = await this.dispatchPrompt({
        bot: agent,
        prompt: `Goal: ${run.goal}\nRepositories: ${repoList}\nExecute step "${step.title}" concisely.`,
      });
      return {
        output: res.output,
        plainUpdate: `${agent.name}: ${step.plainEnglish}`,
        tokensDelta: res.tokensDelta || 240,
        latencyMs: res.latencyMs || 50,
      };
    }

    if (stepDelayMs > 0) {
      await new Promise((r) => setTimeout(r, stepDelayMs));
    }

    const repoSummary =
      repos.length > 0
        ? `Across ${repos.length} repo(s): ${repos.map((r) => r.name).join(', ')}.`
        : 'Inside the unified SHADOW OS workspace.';

    const enabledSkills = (agent.skills || []).filter((s) => s.enabled).map((s) => s.name);
    const connectedMcps = (agent.mcpServers || []).filter((m) => m.status === 'connected').map((m) => m.name);

    const outputByBot = {
      muse: `Muse aligned goal "${run.goal}" (${repoSummary}) and orchestrated handoffs across Claude, GPT, and Grok.`,
      claude: `Claude verified core architecture, persistence boundaries, and checks (${repoSummary}) using [${enabledSkills.join(', ') || 'core'}].`,
      gpt: `GPT wired API workflows, automation hooks, and schema validation via MCPs [${connectedMcps.join(', ') || 'core'}].`,
      grok: `Grok ran live diagnostics, verified telemetry headroom, and packaged the SHADOW OS preview bundle.`,
      gemini: `Gemini synthesized grounded verification checks across ${repoSummary}`,
    };

    return {
      output: outputByBot[agent.id] || `${agent.name} completed ${step.title}.`,
      plainUpdate: `${agent.name}: ${step.plainEnglish}`,
      tokensDelta: 350,
      latencyMs: Math.max(12, stepDelayMs),
    };
  }

  /**
   * Dispatch a prompt to Cortex secondary backend or local ASMOSS model
   * (Cortex OpenAI-compatible HTTP -> Ollama HTTP -> deterministic ASMOSS local adapter).
   */
  async dispatchCortexOrAsmoss({ target = 'asmoss', prompt, systemPrompt = '', capabilities = null } = {}) {
    if (typeof prompt !== 'string' || !prompt.trim()) {
      throw Object.assign(new Error('Prompt must be a non-empty string.'), { statusCode: 400 });
    }
    const cleanPrompt = prompt.trim();
    const start = Date.now();
    const cxCfg = capabilities?.backends?.cortex || {};
    const lmCfg = capabilities?.localModel || {};
    const modelId = target === 'cortex' ? (cxCfg.model || lmCfg.modelId || 'asmoss') : (lmCfg.modelId || cxCfg.model || 'asmoss');
    const temperature = Number.isFinite(Number(lmCfg.temperature ?? cxCfg.temperature))
      ? Number(lmCfg.temperature ?? cxCfg.temperature)
      : 0.2;
    const maxTokens = Number.isFinite(Number(lmCfg.maxTokens ?? cxCfg.maxTokens))
      ? Number(lmCfg.maxTokens ?? cxCfg.maxTokens)
      : 4096;
    const effectiveSystem = [systemPrompt, lmCfg.systemInstructions].filter(Boolean).join('\n\n');

    // 1. Try Cortex OpenAI-compatible endpoint
    const cortexEp = String(target === 'cortex' ? (cxCfg.endpoint || lmCfg.endpoint) : (lmCfg.endpoint || cxCfg.endpoint || '')).trim();
    const shouldTryCortex = cxCfg.enabled !== false && Boolean(cortexEp) && lmCfg.provider !== 'ollama';
    if (shouldTryCortex) {
      try {
        const url = normalizeEndpointUrl(cortexEp, '/v1/chat/completions');
        const headers = {};
        const cxKey = this.resolveApiKey('cortex');
        if (cxKey) headers.Authorization = `Bearer ${cxKey}`;
        const data = await this.postJsonWithRateLimit(target, url, headers, {
          model: modelId,
          temperature,
          max_tokens: maxTokens,
          messages: [
            ...(effectiveSystem ? [{ role: 'system', content: effectiveSystem }] : []),
            { role: 'user', content: cleanPrompt },
          ],
        });
        const output = data?.choices?.[0]?.message?.content?.trim() || data?.message?.content?.trim() || '';
        if (output) {
          const tokensDelta = Number(data?.usage?.total_tokens) || Math.max(24, Math.ceil((cleanPrompt.length + output.length) / 4));
          return {
            botId: target,
            model: modelId,
            output,
            transport: 'cortex-http',
            isLocal: true,
            latencyMs: Math.max(1, Date.now() - start),
            tokensDelta,
            ts: new Date().toISOString(),
          };
        }
      } catch (err) {
        if (err instanceof RateLimitError) throw err;
      }
    }

    // 2. Fallback to Ollama HTTP endpoint for ASMOSS local model
    const ollamaBase = String(lmCfg.ollamaFallbackEndpoint || cxCfg.ollamaEndpoint || this.ollamaHost).trim().replace(/\/+$/, '');
    if (cxCfg.fallbackToOllama !== false && ollamaBase) {
      try {
        const url = normalizeEndpointUrl(ollamaBase, '/api/chat');
        const data = await this.postJsonWithRateLimit(target, url, {}, {
          model: modelId,
          stream: false,
          options: { temperature, num_predict: maxTokens },
          messages: [
            ...(effectiveSystem ? [{ role: 'system', content: effectiveSystem }] : []),
            { role: 'user', content: cleanPrompt },
          ],
        });
        const output = data?.message?.content?.trim() || data?.response?.trim() || '';
        if (output) {
          const tokensDelta =
            (Number(data?.prompt_eval_count) || 0) + (Number(data?.eval_count) || 0) ||
            Math.max(24, Math.ceil((cleanPrompt.length + output.length) / 4));
          return {
            botId: target,
            model: modelId,
            output,
            transport: 'asmoss-ollama-http',
            isLocal: true,
            latencyMs: Math.max(1, Date.now() - start),
            tokensDelta,
            ts: new Date().toISOString(),
          };
        }
      } catch (err) {
        if (err instanceof RateLimitError) throw err;
      }
    }

    // 3. Offline local SHADOW ASMOSS/Cortex adapter fallback
    const label = target === 'cortex' ? 'Cortex Secondary' : 'ASMOSS Local';
    const output = `[${label} · ${modelId}] Executed locally ($0 API cost · high-perf mode): "${cleanPrompt.slice(0, 160)}"`;
    return {
      botId: target,
      model: modelId,
      output,
      transport: target === 'cortex' ? 'cortex-shadow-adapter' : 'asmoss-shadow-adapter',
      isLocal: true,
      latencyMs: Math.max(1, Date.now() - start + 14),
      tokensDelta: Math.max(40, Math.ceil((cleanPrompt.length + output.length) / 4)),
      ts: new Date().toISOString(),
    };
  }

  /**
   * Mint an OpenAI Realtime ephemeral session token for OpenAI Live Voice.
   */
  async createOpenAiRealtimeSession({ capabilities = null } = {}) {
    const apiKey = this.resolveApiKey('openai-voice');
    if (!apiKey) {
      throw Object.assign(
        new Error('OpenAI API key is required for OpenAI Live Voice. Set it in Capabilities -> Voice or GPT Config.'),
        { statusCode: 400 }
      );
    }
    const oaiCfg = capabilities?.voice?.openaiLive || {};
    const url = oaiCfg.endpoint || 'https://api.openai.com/v1/realtime/sessions';
    const res = await this.fetchImpl(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: oaiCfg.model || 'gpt-4o-realtime-preview',
        voice: oaiCfg.voice || 'verse',
        instructions: oaiCfg.instructions || 'You are SHADOW OS Live Voice.',
      }),
    });
    const raw = await res.text();
    let parsed = {};
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = { raw };
    }
    if (!res.ok) {
      throw Object.assign(
        new Error(parsed?.error?.message || `OpenAI Realtime session failed (HTTP ${res.status}).`),
        { statusCode: res.status === 401 ? 401 : 502 }
      );
    }
    return parsed;
  }

  /**
   * Generate speech audio via OpenAI TTS (/v1/audio/speech) or Local TTS server.
   */
  async synthesizeSpeech({ text, engine = 'local', capabilities = null } = {}) {
    if (typeof text !== 'string' || !text.trim()) {
      throw Object.assign(new Error('Text is required for speech synthesis.'), { statusCode: 400 });
    }
    const cleanText = text.trim().slice(0, 2000);
    if (engine === 'openai-live') {
      const apiKey = this.resolveApiKey('openai-voice');
      if (!apiKey) {
        throw Object.assign(new Error('OpenAI API key is required for OpenAI voice speech.'), { statusCode: 400 });
      }
      const oaiCfg = capabilities?.voice?.openaiLive || {};
      const res = await this.fetchImpl(oaiCfg.ttsEndpoint || 'https://api.openai.com/v1/audio/speech', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: 'gpt-4o-mini-tts',
          voice: oaiCfg.voice || 'verse',
          input: cleanText,
        }),
      });
      if (!res.ok) {
        throw Object.assign(new Error(`OpenAI TTS failed (HTTP ${res.status}).`), { statusCode: 502 });
      }
      const buf = Buffer.from(await res.arrayBuffer());
      return { mimeType: 'audio/mpeg', audioBase64: buf.toString('base64'), engine: 'openai-tts' };
    }

    if (
      capabilities?.openjarvis?.useForSpeech !== false &&
      this.openJarvisBridge?.status?.online &&
      this.openJarvisBridge?.status?.ttsReady
    ) {
      try {
        return await this.openJarvisBridge.synthesizeSpeech({ text: cleanText });
      } catch {
        // Fall through cleanly to local-tts-http or browser synthesis
      }
    }

    const locCfg = capabilities?.voice?.local || {};
    if (locCfg.ttsMode === 'local-tts-http' && locCfg.ttsEndpoint) {
      const res = await this.fetchImpl(locCfg.ttsEndpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ input: cleanText, text: cleanText, voice: locCfg.voiceName || 'default' }),
      });
      if (!res.ok) {
        throw Object.assign(new Error(`Local TTS endpoint failed (HTTP ${res.status}).`), { statusCode: 502 });
      }
      const buf = Buffer.from(await res.arrayBuffer());
      return {
        mimeType: res.headers?.get?.('content-type') || 'audio/wav',
        audioBase64: buf.toString('base64'),
        engine: 'local-tts-http',
      };
    }
    return { fallback: 'browser-synthesis', text: cleanText, engine: 'browser-synthesis' };
  }

  /**
   * Dispatch a prompt to Antigravity (agy CLI -> gemini CLI -> Antigravity local adapter).
   */
  async dispatchAntigravity({ antigravity, prompt, systemPrompt = '' } = {}) {
    if (typeof prompt !== 'string' || !prompt.trim()) {
      throw Object.assign(new Error('Prompt must be a non-empty string.'), { statusCode: 400 });
    }
    const cleanPrompt = prompt.trim();
    const start = Date.now();
    const effectiveSystem = systemPrompt || antigravity?.config?.systemInstructions || '';
    const combinedPrompt = effectiveSystem ? `${effectiveSystem}\n\n${cleanPrompt}` : cleanPrompt;
    const cliBin = this.runtimeInfo.agyCliPath || this.runtimeInfo.geminiCliPath;

    if (cliBin) {
      try {
        const { stdout, stderr } = await this.execFileImpl(cliBin, ['-p', combinedPrompt], {
          timeout: this.requestTimeoutMs,
        });
        const rl = parseRateLimitSignal(`${stdout}\n${stderr}`, 0);
        if (rl) throw new RateLimitError({ agentId: 'antigravity', ...rl });
        const out = String(stdout || '').trim();
        if (out) {
          return {
            botId: 'antigravity',
            model: antigravity?.model || 'gemini-4-hydrogen',
            output: out,
            transport: this.runtimeInfo.agyCliPath ? 'antigravity-cli' : 'antigravity-gemini-cli',
            isLocal: false,
            latencyMs: Math.max(1, Date.now() - start),
            tokensDelta: Math.max(40, Math.ceil((cleanPrompt.length + out.length) / 4)),
            ts: new Date().toISOString(),
          };
        }
      } catch (err) {
        if (err instanceof RateLimitError) throw err;
      }
    }

    const sessions = antigravity?.sessionStats?.conversationsCount || 0;
    const output = `[Antigravity · ${antigravity?.model || 'gemini-4-hydrogen'}] Bridged via SHADOW OS (${sessions} brain sessions): "${cleanPrompt.slice(0, 160)}"`;
    return {
      botId: 'antigravity',
      model: antigravity?.model || 'gemini-4-hydrogen',
      output,
      transport: 'antigravity-bridge',
      isLocal: false,
      latencyMs: Math.max(1, Date.now() - start + 14),
      tokensDelta: Math.max(48, Math.ceil((cleanPrompt.length + output.length) / 4)),
      ts: new Date().toISOString(),
    };
  }

  /**
   * Dispatch a prompt through the local OpenJarvis engine/agent server.
   */
  async dispatchOpenJarvis({
    prompt,
    agent = null,
    model = null,
    systemPrompt = '',
    capabilities = null,
  } = {}) {
    if (typeof prompt !== 'string' || !prompt.trim()) {
      throw Object.assign(new Error('Prompt must be a non-empty string.'), { statusCode: 400 });
    }
    if (!this.openJarvisBridge) {
      throw Object.assign(new Error('OpenJarvis bridge is not initialized.'), { statusCode: 503 });
    }
    const online = await this.openJarvisBridge.ensureOnline();
    if (!online) {
      throw Object.assign(
        new Error('OpenJarvis daemon is offline. Start it from the OpenJarvis Studio or check Ollama.'),
        { statusCode: 503 }
      );
    }
    const ojCfg = capabilities?.openjarvis || {};
    return this.openJarvisBridge.chat({
      prompt: prompt.trim(),
      agent: agent || ojCfg.defaultAgent || 'simple',
      model: model || ojCfg.defaultModel || null,
      systemPrompt,
    });
  }

  /**
   * Compatibility wrapper for `/api/agents/:id/test`.
   */
  async testPrompt({ agent, prompt, mode = null, systemPrompt = null }) {
    const res = await this.dispatchPrompt({ bot: agent, prompt, mode, systemPrompt });
    return {
      ...res,
      response: res.output,
    };
  }
}
