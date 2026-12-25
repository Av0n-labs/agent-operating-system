import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { createDefaultCapabilities, sanitizeCapabilities } from './capabilities.js';

export const LEGACY_ID_MAP = Object.freeze(
  Object.assign(Object.create(null), {
    'claude-code': 'claude',
    ollama: 'muse',
    codex: 'gpt',
    antigravity: 'grok',
  })
);

function resolveLegacyId(rawId) {
  return typeof rawId === 'string' && Object.hasOwn(LEGACY_ID_MAP, rawId) ? LEGACY_ID_MAP[rawId] : rawId;
}

const VALID_EXECUTION_MODES = new Set(['auto', 'live-api', 'live-cli', 'local-app', 'standby']);

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeExecutionMode(mode, fallback = 'auto') {
  if (mode === 'live') return 'live-api';
  if (mode === 'local-http') return 'auto';
  return VALID_EXECUTION_MODES.has(mode) ? mode : fallback;
}

export function maskApiKey(rawKey) {
  if (typeof rawKey !== 'string') return '';
  const trimmed = rawKey.trim();
  if (!trimmed) return '';
  if (trimmed.length <= 8) {
    return '*'.repeat(Math.max(4, trimmed.length));
  }
  return `${trimmed.slice(0, 3)}...${trimmed.slice(-4)}`;
}

/**
 * Create the default initial configuration for the five canonical SHADOW OS bots:
 * claude, muse, gpt, grok, and gemini.
 */
export function createDefaultBots() {
  const now = new Date().toISOString();
  return [
    {
      id: 'claude',
      name: 'Claude',
      provider: 'Anthropic',
      role: 'Architecture, Deep Reasoning & Code Verification',
      model: process.env.ANTHROPIC_MODEL || 'claude-sonnet-4-20250514',
      endpoint: process.env.ANTHROPIC_ENDPOINT || 'https://api.anthropic.com/v1/messages',
      executionMode: 'auto',
      status: 'idle',
      runtimeDetected: false,
      runtimeDetail: 'Pending probe',
      currentTask: '',
      lastHeartbeat: now,
      lastResponse: '',
      lastLatencyMs: 0,
      rateLimitUntil: null,
      defaultCooldownMs: 15000,
      metrics: {
        requestsTotal: 0,
        requestsRemaining: 1000,
        requestsLimit: 1000,
        tokensUsed: 0,
        tokensLimit: 1000000,
        errorCount: 0,
        loadPct: 0,
      },
      config: {
        temperature: 0.2,
        maxTokens: 4096,
        systemInstructions:
          'You are Claude inside SHADOW OS. Focus on system architecture, atomic persistence, edge-case guards, and comprehensive verification.',
        hasApiKey: false,
        maskedKey: '',
      },
      capabilities: ['architecture', 'reasoning', 'code-verification', 'anthropic-api', 'claude-cli'],
      mcpServers: [
        {
          id: 'mcp-filesystem',
          name: 'Workspace Filesystem',
          transport: 'stdio',
          endpoint: 'npx -y @modelcontextprotocol/server-filesystem ./managed-repos',
          status: 'connected',
          latencyMs: 12,
          tools: ['read_file', 'write_file', 'list_directory', 'search_files'],
        },
        {
          id: 'mcp-claude-git',
          name: 'Git Diff & Blame MCP',
          transport: 'stdio',
          endpoint: 'claude-mcp-git --repo-root ./managed-repos',
          status: 'connected',
          latencyMs: 18,
          tools: ['git_status', 'git_diff', 'git_log', 'git_worktree'],
        },
      ],
      skills: [
        {
          id: 'skill-claude-md-reader',
          name: 'claude-md-conventions',
          description: 'Reads CLAUDE.md and .claude/ conventions across cloned repositories.',
          source: '~/.claude/skills/conventions/SKILL.md',
          enabled: true,
          content: 'Respect project-specific CLAUDE.md rules, test commands, and lint boundaries in every target repo.',
        },
        {
          id: 'skill-atomic-persistence',
          name: 'atomic-checkpointing',
          description: 'Ensures rate-limit recovery writes atomic temp-file checkpoints.',
          source: 'builtin://skills/atomic-checkpointing/SKILL.md',
          enabled: true,
          content: 'Write checkpoints via temp file + rename so abrupt shutdowns or HTTP 429 pauses never corrupt progress.',
        },
      ],
      plugins: [
        {
          id: 'plugin-claude-cli',
          name: 'Claude Runtime Bridge',
          version: '2.0.0',
          provider: 'Anthropic',
          status: 'enabled',
          capabilities: ['messages-api', 'cli-exec', 'rate-limit-header-parse'],
        },
      ],
      logs: [
        { ts: now, level: 'info', message: 'Claude bot initialized in SHADOW OS.' },
      ],
    },
    {
      id: 'muse',
      name: 'Muse',
      provider: 'Muse',
      role: 'Creative Synthesis, Mediator & Local Mesh Router',
      model: process.env.MUSE_MODEL || 'llama3.2:latest',
      endpoint:
        process.env.MUSE_ENDPOINT ||
        process.env.MUSE_API_URL ||
        process.env.OLLAMA_HOST ||
        'http://127.0.0.1:11434',
      executionMode: 'auto',
      status: 'idle',
      runtimeDetected: false,
      runtimeDetail: 'Pending probe',
      currentTask: '',
      lastHeartbeat: now,
      lastResponse: '',
      lastLatencyMs: 0,
      rateLimitUntil: null,
      defaultCooldownMs: 5000,
      metrics: {
        requestsTotal: 0,
        requestsRemaining: 1000,
        requestsLimit: 1000,
        tokensUsed: 0,
        tokensLimit: 1000000,
        errorCount: 0,
        loadPct: 0,
      },
      config: {
        temperature: 0.4,
        maxTokens: 2048,
        systemInstructions:
          'You are Muse, the SHADOW OS mediator and synthesis router. Coordinate handoffs across Claude, GPT, and Grok, translate goals cleanly, and maintain local mesh clarity.',
        hasApiKey: false,
        maskedKey: '',
      },
      capabilities: ['mediation', 'creative-synthesis', 'local-app', 'http-endpoint', 'ollama-compat'],
      mcpServers: [
        {
          id: 'mcp-muse-endpoint',
          name: 'Muse Local Mesh & HTTP Endpoint',
          transport: 'http',
          endpoint:
            process.env.MUSE_ENDPOINT ||
            process.env.MUSE_API_URL ||
            process.env.OLLAMA_HOST ||
            'http://127.0.0.1:11434',
          status: 'probing',
          latencyMs: null,
          tools: ['api_tags', 'api_chat', 'mesh_mediate', 'creative_synthesis'],
        },
      ],
      skills: [
        {
          id: 'skill-goal-translator',
          name: 'shadow-mediator',
          description: 'Converts operator goals into step-by-step 4-bot orchestration plans.',
          source: 'builtin://skills/shadow-mediator/SKILL.md',
          enabled: true,
          content: 'Summarize progress across Claude, Muse, GPT, and Grok with clear operational telemetry.',
        },
        {
          id: 'skill-limit-handoff',
          name: 'rate-limit-handoff',
          description: 'Coordinates clean pause checkpoints and automatic resumes on HTTP 429.',
          source: 'builtin://skills/rate-limit-handoff/SKILL.md',
          enabled: true,
          content: 'When a bot hits HTTP 429, save state atomically and schedule auto-resume.',
        },
      ],
      plugins: [
        {
          id: 'plugin-muse-bridge',
          name: 'Muse Local & HTTP Bridge',
          version: '2.0.0',
          provider: 'Muse',
          status: 'enabled',
          capabilities: ['model-discovery', 'local-mediation', 'http-compat'],
        },
      ],
      logs: [
        { ts: now, level: 'info', message: 'Muse bot initialized in SHADOW OS.' },
      ],
    },
    {
      id: 'gpt',
      name: 'GPT',
      provider: 'OpenAI',
      role: 'API Workflows, Systems Engineering & Automation',
      model: process.env.OPENAI_MODEL || 'gpt-4o-mini',
      endpoint: process.env.OPENAI_ENDPOINT || 'https://api.openai.com/v1/chat/completions',
      executionMode: 'auto',
      status: 'idle',
      runtimeDetected: false,
      runtimeDetail: 'Pending probe',
      currentTask: '',
      lastHeartbeat: now,
      lastResponse: '',
      lastLatencyMs: 0,
      rateLimitUntil: null,
      defaultCooldownMs: 12000,
      metrics: {
        requestsTotal: 0,
        requestsRemaining: 1000,
        requestsLimit: 1000,
        tokensUsed: 0,
        tokensLimit: 1000000,
        errorCount: 0,
        loadPct: 0,
      },
      config: {
        temperature: 0.3,
        maxTokens: 4096,
        systemInstructions:
          'You are GPT inside SHADOW OS. Specialize in API contracts, automation workflows, package scripts, and structured verification.',
        hasApiKey: false,
        maskedKey: '',
      },
      capabilities: ['api-workflows', 'systems-engineering', 'automation', 'openai-api', 'openai-cli'],
      mcpServers: [
        {
          id: 'mcp-gh-actions',
          name: 'GitHub Actions & Release MCP',
          transport: 'http',
          endpoint: 'http://127.0.0.1:8788/mcp/actions',
          status: 'connected',
          latencyMs: 41,
          tools: ['generate_workflow', 'validate_yaml', 'inspect_checks'],
        },
        {
          id: 'mcp-openapi',
          name: 'API Schema Verifier',
          transport: 'stdio',
          endpoint: 'shadow-mcp-schema --strict',
          status: 'standby',
          latencyMs: 16,
          tools: ['validate_routes', 'generate_client_types'],
        },
      ],
      skills: [
        {
          id: 'skill-ci-pipeline',
          name: 'github-actions-ci',
          description: 'Authors deterministic GitHub Actions CI workflows and test gates.',
          source: 'builtin://skills/github-actions-ci/SKILL.md',
          enabled: true,
          content: 'Create minimal, pinned Node.js CI workflows running syntax checks and automated tests.',
        },
        {
          id: 'skill-api-contracts',
          name: 'api-contract-author',
          description: 'Produces clean REST/SSE contract specifications and endpoint guards.',
          source: 'builtin://skills/api-contract-author/SKILL.md',
          enabled: true,
          content: 'Ensure strict HTTP status codes, JSON validation, and non-leaking secret projections.',
        },
      ],
      plugins: [
        {
          id: 'plugin-gpt-workflows',
          name: 'GPT Workflow Engine',
          version: '2.1.0',
          provider: 'OpenAI',
          status: 'enabled',
          capabilities: ['chat-completions', 'cli-exec', 'schema-check'],
        },
      ],
      logs: [
        { ts: now, level: 'info', message: 'GPT bot initialized in SHADOW OS.' },
      ],
    },
    {
      id: 'grok',
      name: 'Grok',
      provider: 'xAI',
      role: 'Real-Time Diagnostics, Telemetry & Fast Execution',
      model: process.env.XAI_MODEL || process.env.GROK_MODEL || 'grok-3-mini',
      endpoint: process.env.XAI_ENDPOINT || process.env.GROK_ENDPOINT || 'https://api.x.ai/v1/chat/completions',
      executionMode: 'auto',
      status: 'idle',
      runtimeDetected: false,
      runtimeDetail: 'Pending probe',
      currentTask: '',
      lastHeartbeat: now,
      lastResponse: '',
      lastLatencyMs: 0,
      rateLimitUntil: null,
      defaultCooldownMs: 12000,
      metrics: {
        requestsTotal: 0,
        requestsRemaining: 1000,
        requestsLimit: 1000,
        tokensUsed: 0,
        tokensLimit: 1000000,
        errorCount: 0,
        loadPct: 0,
      },
      config: {
        temperature: 0.4,
        maxTokens: 2048,
        systemInstructions:
          'You are Grok inside SHADOW OS. Provide rapid diagnostics, live telemetry analysis, and fast execution sweeps across active bots.',
        hasApiKey: false,
        maskedKey: '',
      },
      capabilities: ['diagnostics', 'telemetry', 'fast-execution', 'xai-api'],
      mcpServers: [
        {
          id: 'mcp-telemetry',
          name: 'SHADOW Telemetry Probe MCP',
          transport: 'sse',
          endpoint: 'http://127.0.0.1:8789/mcp/telemetry/sse',
          status: 'connected',
          latencyMs: 19,
          tools: ['read_metrics', 'inspect_latency', 'check_rate_limits'],
        },
      ],
      skills: [
        {
          id: 'skill-telemetry-sweep',
          name: 'realtime-telemetry-sweep',
          description: 'Analyzes bot latency, throughput, and rate-limit headroom.',
          source: 'builtin://skills/realtime-telemetry-sweep/SKILL.md',
          enabled: true,
          content: 'Monitor HTTP 429 windows, token consumption, and SSE event streams in real time.',
        },
      ],
      plugins: [
        {
          id: 'plugin-grok-telemetry',
          name: 'Grok Telemetry Bridge',
          version: '2.0.0',
          provider: 'xAI',
          status: 'enabled',
          capabilities: ['xai-chat-completions', 'telemetry-audit', 'fast-sweep'],
        },
      ],
      logs: [
        { ts: now, level: 'info', message: 'Grok bot initialized in SHADOW OS.' },
      ],
    },
    {
      id: 'gemini',
      name: 'Gemini',
      provider: 'Google',
      role: 'Multimodal Analysis, Grounded Research & Fast Synthesis',
      model: process.env.GEMINI_MODEL || 'gemini-2.5-flash',
      endpoint: process.env.GEMINI_ENDPOINT || 'https://generativelanguage.googleapis.com/v1beta',
      executionMode: 'auto',
      status: 'idle',
      runtimeDetected: false,
      runtimeDetail: 'Pending probe',
      currentTask: '',
      lastHeartbeat: now,
      lastResponse: '',
      lastLatencyMs: 0,
      rateLimitUntil: null,
      defaultCooldownMs: 12000,
      metrics: {
        requestsTotal: 0,
        requestsRemaining: 1000,
        requestsLimit: 1000,
        tokensUsed: 0,
        tokensLimit: 1000000,
        errorCount: 0,
        loadPct: 0,
      },
      config: {
        temperature: 0.3,
        maxTokens: 4096,
        systemInstructions:
          'You are Gemini inside SHADOW OS. Synthesize large context, grounded research, and fast verification across the multi-bot mesh.',
        hasApiKey: false,
        maskedKey: '',
      },
      capabilities: ['multimodal-analysis', 'grounded-research', 'fast-synthesis', 'gemini-api', 'gemini-cli'],
      mcpServers: [
        {
          id: 'mcp-gemini-cli',
          name: 'Gemini API & CLI Bridge',
          transport: 'http',
          endpoint: process.env.GEMINI_ENDPOINT || 'https://generativelanguage.googleapis.com/v1beta',
          status: 'standby',
          latencyMs: 14,
          tools: ['generate_content', 'cli_prompt', 'grounded_search'],
        },
      ],
      skills: [
        {
          id: 'skill-gemini-grounding',
          name: 'gemini-research-synthesis',
          description: 'Synthesizes large codebases and documentation with Gemini API / CLI.',
          source: '~/.gemini/settings.json',
          enabled: true,
          content: 'Provide concise, grounded answers across workspace files and web context.',
        },
      ],
      plugins: [
        {
          id: 'plugin-gemini-bridge',
          name: 'Gemini Runtime Bridge',
          version: '2.0.0',
          provider: 'Google',
          status: 'enabled',
          capabilities: ['generate-content-api', 'gemini-cli', 'rate-limit-parse'],
        },
      ],
      logs: [
        { ts: now, level: 'info', message: 'Gemini bot initialized in SHADOW OS.' },
      ],
    },
  ];
}

export const createDefaultAgents = createDefaultBots;

/**
 * Default Antigravity agent/IDE runtime profile (tracked alongside the 5 core bots).
 */
export function createDefaultAntigravity() {
  const now = new Date().toISOString();
  return {
    id: 'antigravity',
    name: 'Antigravity',
    provider: 'Google DeepMind',
    role: 'Agentic IDE, Multi-Step Coding & Brain Telemetry',
    model: process.env.ANTIGRAVITY_MODEL || 'gemini-4-hydrogen',
    endpoint: process.env.GEMINI_ENDPOINT || 'https://generativelanguage.googleapis.com/v1beta',
    executionMode: 'auto',
    status: 'idle',
    runtimeDetected: false,
    runtimeDetail: 'Pending probe',
    currentTask: '',
    lastHeartbeat: now,
    lastResponse: '',
    lastLatencyMs: 0,
    rateLimitUntil: null,
    defaultCooldownMs: 12000,
    sessionStats: {
      appDetected: false,
      ideDetected: false,
      conversationsCount: 0,
      artifactsCount: 0,
      brainBytes: 0,
      brainDir: path.join(os.homedir(), '.gemini', 'antigravity', 'brain'),
    },
    metrics: {
      requestsTotal: 0,
      requestsRemaining: 1000,
      requestsLimit: 1000,
      tokensUsed: 0,
      tokensLimit: 2000000,
      errorCount: 0,
      loadPct: 0,
    },
    config: {
      temperature: 0.2,
      maxTokens: 8192,
      systemInstructions:
        'You are Antigravity inside SHADOW OS. Coordinate workspace coding, tool execution, and agentic verification.',
      hasApiKey: false,
      maskedKey: '',
    },
    capabilities: ['agentic-ide', 'gemini-cli', 'brain-telemetry', 'mcp', 'skills'],
    mcpServers: [
      {
        id: 'mcp-antigravity-brain',
        name: 'Antigravity Brain & Workspace',
        transport: 'stdio',
        endpoint: '~/.gemini/antigravity/brain',
        status: 'connected',
        latencyMs: 8,
        tools: ['read_transcript', 'list_artifacts', 'session_usage'],
      },
    ],
    skills: [
      {
        id: 'skill-antigravity-core',
        name: 'antigravity-workspace-agent',
        description: 'Reads ~/.gemini/antigravity sessions, artifacts, and Gemini CLI bridge.',
        source: '~/.gemini/antigravity',
        enabled: true,
        content: 'Track Antigravity IDE load, local brain token estimates, and active sessions.',
      },
    ],
    plugins: [
      {
        id: 'plugin-antigravity-bridge',
        name: 'Antigravity IDE & CLI Bridge',
        version: '2.0.0',
        provider: 'Google DeepMind',
        status: 'enabled',
        capabilities: ['brain-scan', 'gemini-cli-bridge', 'session-telemetry'],
      },
    ],
    logs: [
      { ts: now, level: 'info', message: 'Antigravity runtime monitor initialized in SHADOW OS.' },
    ],
  };
}

/**
 * Atomic file-backed persistence store for SHADOW OS.
 * Saves global state (`orchestrator-state.json`) and per-run checkpoints (`runs/<id>.json`).
 * Stores raw API keys server-side in `this.secrets` and never returns them in public state.
 */
export class StateStore {
  constructor(dataDir = path.resolve(process.cwd(), 'data')) {
    this.dataDir = dataDir;
    this.runsDir = path.join(this.dataDir, 'runs');
    this.stateFile = path.join(this.dataDir, 'orchestrator-state.json');
    this.secrets = Object.create(null);
    this.savedRunStamps = new Map();
    this.ensureDirs();
  }

  ensureDirs() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    fs.mkdirSync(this.runsDir, { recursive: true });
  }

  getSecretApiKey(botId) {
    return typeof botId === 'string' && Object.hasOwn(this.secrets, botId) ? this.secrets[botId] : '';
  }

  setSecretApiKey(botId, rawKey) {
    if (rawKey === '' || rawKey === null) {
      delete this.secrets[botId];
      return { hasApiKey: false, maskedKey: '' };
    }
    if (typeof rawKey === 'string') {
      const trimmed = rawKey.trim();
      if (!trimmed) {
        delete this.secrets[botId];
        return { hasApiKey: false, maskedKey: '' };
      }
      this.secrets[botId] = trimmed;
      return { hasApiKey: true, maskedKey: maskApiKey(trimmed) };
    }
    const existing = this.getSecretApiKey(botId);
    return { hasApiKey: Boolean(existing), maskedKey: maskApiKey(existing) };
  }

  /**
   * Return a clean, secret-free bot projection conforming to PROJECT.md § Interface Contracts,
   * while preserving non-secret compatibility aliases for existing UI consumers.
   */
  sanitizeBot(bot) {
    if (!isPlainObject(bot)) return null;
    const rawKey = this.getSecretApiKey(bot.id);
    const hasApiKey = Boolean(rawKey);
    const maskedKey = hasApiKey ? maskApiKey(rawKey) : '';

    const botConfig = isPlainObject(bot.config) ? bot.config : {};
    const botParams = isPlainObject(bot.parameters) ? bot.parameters : {};
    const botRateLimit = isPlainObject(bot.rateLimit) ? bot.rateLimit : {};
    const metricsSrc = isPlainObject(bot.metrics) ? bot.metrics : botRateLimit;
    const requestsLimit = Number.isFinite(Number(metricsSrc.requestsLimit))
      ? Number(metricsSrc.requestsLimit)
      : 1000;
    const requestsRemaining = Number.isFinite(Number(metricsSrc.requestsRemaining))
      ? Number(metricsSrc.requestsRemaining)
      : requestsLimit;
    const requestsTotal = Number.isFinite(Number(metricsSrc.requestsTotal))
      ? Number(metricsSrc.requestsTotal)
      : 0;
    const tokensUsed = Number.isFinite(Number(metricsSrc.tokensUsed))
      ? Number(metricsSrc.tokensUsed)
      : 0;
    const tokensLimit = Number.isFinite(Number(metricsSrc.tokensLimit))
      ? Number(metricsSrc.tokensLimit)
      : 1000000;
    const errorCount = Number.isFinite(Number(metricsSrc.errorCount))
      ? Number(metricsSrc.errorCount)
      : 0;
    const loadPct = Number.isFinite(Number(metricsSrc.loadPct))
      ? Number(metricsSrc.loadPct)
      : 0;

    const temperature = Number.isFinite(Number(botConfig.temperature ?? botParams.temperature))
      ? Number(botConfig.temperature ?? botParams.temperature)
      : 0.4;
    const maxTokens = Number.isFinite(Number(botConfig.maxTokens ?? botParams.maxTokens))
      ? Number(botConfig.maxTokens ?? botParams.maxTokens)
      : 2048;
    const systemInstructions = String(
      botConfig.systemInstructions ?? bot.systemInstructions ?? ''
    );
    const hasExplicitRateLimitUntil =
      Object.prototype.hasOwnProperty.call(bot, 'rateLimitUntil') && bot.rateLimitUntil !== undefined;
    const rateLimitUntil = hasExplicitRateLimitUntil
      ? (bot.rateLimitUntil ?? null)
      : (botRateLimit.resetAt ?? null);
    const defaultCooldownMs = Number.isFinite(Number(bot.defaultCooldownMs ?? botRateLimit.defaultCooldownMs))
      ? Number(bot.defaultCooldownMs ?? botRateLimit.defaultCooldownMs)
      : 12000;

    return {
      id: bot.id,
      name: bot.name,
      provider: bot.provider,
      role: bot.role,
      model: bot.model,
      endpoint: bot.endpoint || '',
      executionMode: normalizeExecutionMode(bot.executionMode, 'auto'),
      status: bot.status || 'idle',
      runtimeDetected: Boolean(bot.runtimeDetected),
      runtimeDetail: typeof bot.runtimeDetail === 'string' ? bot.runtimeDetail : 'Pending probe',
      currentTask: bot.currentTask || '',
      lastHeartbeat: bot.lastHeartbeat || new Date().toISOString(),
      lastResponse: typeof bot.lastResponse === 'string' ? bot.lastResponse : '',
      lastLatencyMs: Number.isFinite(Number(bot.lastLatencyMs)) ? Number(bot.lastLatencyMs) : 0,
      rateLimitUntil,
      defaultCooldownMs,
      metrics: {
        requestsTotal,
        requestsRemaining,
        requestsLimit,
        tokensUsed,
        tokensLimit,
        errorCount,
        loadPct,
      },
      config: {
        temperature,
        maxTokens,
        systemInstructions,
        hasApiKey,
        maskedKey,
      },
      capabilities: Array.isArray(bot.capabilities) ? [...bot.capabilities] : [],
      mcpServers: Array.isArray(bot.mcpServers) ? bot.mcpServers.map((m) => ({ ...m })) : [],
      skills: Array.isArray(bot.skills) ? bot.skills.map((s) => ({ ...s })) : [],
      plugins: Array.isArray(bot.plugins) ? bot.plugins.map((p) => ({ ...p })) : [],
      logs: Array.isArray(bot.logs) ? bot.logs.map((l) => ({ ...l })) : [],
      forceRateLimitNext: Boolean(bot.forceRateLimitNext),
      // Non-secret compatibility aliases for existing public/app.js until M2 HUD upgrade
      rateLimit: {
        requestsRemaining,
        requestsLimit,
        tokensUsed,
        tokensLimit,
        resetAt: rateLimitUntil,
        autoPauseEnabled: bot.id !== 'muse',
        defaultCooldownMs,
      },
      systemInstructions,
      parameters: {
        temperature,
        maxTokens,
      },
    };
  }

  getSecretMeta(secretId) {
    const raw = this.getSecretApiKey(secretId);
    const hasApiKey = Boolean(raw);
    return { hasApiKey, maskedKey: hasApiKey ? maskApiKey(raw) : '' };
  }

  sanitizeCapabilitiesState(rawCaps) {
    return sanitizeCapabilities(rawCaps, (secretId) => this.getSecretMeta(secretId));
  }

  sanitizeAntigravity(rawAg) {
    const def = createDefaultAntigravity();
    const src = isPlainObject(rawAg) ? { ...def, ...rawAg, id: 'antigravity' } : def;
    const base = this.sanitizeBot(src);
    const sSrc = isPlainObject(src.sessionStats) ? src.sessionStats : {};
    return {
      ...base,
      id: 'antigravity',
      name: 'Antigravity',
      sessionStats: {
        appDetected: Boolean(sSrc.appDetected),
        ideDetected: Boolean(sSrc.ideDetected),
        conversationsCount: Number(sSrc.conversationsCount) || 0,
        artifactsCount: Number(sSrc.artifactsCount) || 0,
        brainBytes: Number(sSrc.brainBytes) || 0,
        brainDir: typeof sSrc.brainDir === 'string' ? sSrc.brainDir : def.sessionStats.brainDir,
      },
    };
  }

  getPublicState(state, extras = {}) {
    const rawBots = state?.bots || state?.agents || [];
    const sanitizedBots = rawBots.map((bot) => this.sanitizeBot(bot));
    const antigravity = this.sanitizeAntigravity(state?.antigravity);
    const capabilities = this.sanitizeCapabilitiesState(state?.capabilities);
    return {
      version: state?.version ?? 2,
      updatedAt: state?.updatedAt || new Date().toISOString(),
      system: extras.system || state?.system || { osName: 'SHADOW OS' },
      bots: sanitizedBots,
      agents: sanitizedBots,
      antigravity,
      capabilities,
      runs: Array.isArray(state?.runs) ? state.runs : [],
      repos: Array.isArray(state?.repos) ? state.repos : [],
      commandQueue: Array.isArray(state?.commandQueue) ? state.commandQueue : [],
      activeRunId: state?.activeRunId ?? null,
      apps: Array.isArray(state?.apps) ? state.apps : [],
      localEnvironment: state?.localEnvironment || {
        hostname: os.hostname(),
        platform: process.platform,
        nodeVersion: process.version,
      },
      ...extras,
    };
  }

  /**
   * Atomically write JSON data using temp file + rename so crashes or rate-limit pauses
   * never leave partial/corrupted state files on disk.
   */
  writeJsonAtomic(filePath, payload) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), 'utf8');
    fs.renameSync(tmpPath, filePath);
  }

  readJsonSafe(filePath, fallback = null) {
    try {
      if (!fs.existsSync(filePath)) return fallback;
      const raw = fs.readFileSync(filePath, 'utf8');
      return JSON.parse(raw);
    } catch {
      return fallback;
    }
  }

  loadState() {
    const saved = this.readJsonSafe(this.stateFile, null);
    const defaultBots = createDefaultBots();
    this.savedRunStamps.clear();

    if (!isPlainObject(saved)) {
      const initial = {
        version: 2,
        updatedAt: new Date().toISOString(),
        bots: defaultBots,
        agents: defaultBots,
        antigravity: createDefaultAntigravity(),
        capabilities: createDefaultCapabilities(),
        repos: [],
        runs: [],
        commandQueue: [],
        activeRunId: null,
        apps: [],
        localEnvironment: {
          hostname: os.hostname(),
          platform: process.platform,
          nodeVersion: process.version,
        },
      };
      return this.saveState(initial);
    }

    // Hydrate server-side secrets (supporting legacy IDs or inline config.apiKey migration)
    this.secrets = Object.create(null);
    if (isPlainObject(saved.secrets)) {
      for (const [rawId, keyVal] of Object.entries(saved.secrets)) {
        const canonicalId = resolveLegacyId(rawId);
        if (typeof keyVal === 'string' && keyVal.trim()) {
          this.secrets[canonicalId] = keyVal.trim();
        }
      }
    }

    const savedList = Array.isArray(saved.bots)
      ? saved.bots
      : Array.isArray(saved.agents)
        ? saved.agents
        : [];

    const existingByCanonicalId = new Map();
    for (const item of savedList) {
      if (!isPlainObject(item) || !item.id) continue;
      const canonicalId = resolveLegacyId(item.id);
      const itemConfig = isPlainObject(item.config) ? item.config : null;
      const inlineKey = itemConfig?.apiKey || item.apiKey || item._apiKey;
      if (typeof inlineKey === 'string' && inlineKey.trim() && !this.secrets[canonicalId]) {
        this.secrets[canonicalId] = inlineKey.trim();
      }
      if (!existingByCanonicalId.has(canonicalId) || item.id === canonicalId) {
        existingByCanonicalId.set(canonicalId, item);
      }
    }

    const mergedBots = defaultBots.map((def) => {
      const prev = existingByCanonicalId.get(def.id);
      if (!prev) {
        return this.sanitizeBot(def);
      }

      const isCanonical = prev.id === def.id;
      const prevConfig = isPlainObject(prev.config) ? prev.config : {};
      const prevParams = isPlainObject(prev.parameters) ? prev.parameters : {};
      const prevRateLimit = isPlainObject(prev.rateLimit) ? prev.rateLimit : {};
      const prevMetrics = isPlainObject(prev.metrics) ? prev.metrics : prevRateLimit;
      const hasExplicitRateLimitUntil =
        Object.prototype.hasOwnProperty.call(prev, 'rateLimitUntil') && prev.rateLimitUntil !== undefined;
      const prevRateLimitUntil = hasExplicitRateLimitUntil
        ? (prev.rateLimitUntil ?? null)
        : (prevRateLimit.resetAt ?? null);

      if (isCanonical) {
        const merged = {
          ...def,
          ...prev,
          id: def.id,
          executionMode: normalizeExecutionMode(prev.executionMode, def.executionMode),
          runtimeDetected: typeof prev.runtimeDetected === 'boolean' ? prev.runtimeDetected : def.runtimeDetected,
          runtimeDetail: typeof prev.runtimeDetail === 'string' ? prev.runtimeDetail : def.runtimeDetail,
          currentTask: typeof prev.currentTask === 'string' ? prev.currentTask : '',
          lastResponse: typeof prev.lastResponse === 'string' ? prev.lastResponse : '',
          lastLatencyMs: Number.isFinite(Number(prev.lastLatencyMs)) ? Number(prev.lastLatencyMs) : 0,
          rateLimitUntil: prevRateLimitUntil,
          defaultCooldownMs: Number.isFinite(Number(prev.defaultCooldownMs ?? prevRateLimit.defaultCooldownMs))
            ? Number(prev.defaultCooldownMs ?? prevRateLimit.defaultCooldownMs)
            : def.defaultCooldownMs,
          metrics: {
            ...def.metrics,
            ...prevMetrics,
          },
          config: {
            ...def.config,
            ...prevConfig,
            temperature: Number.isFinite(Number(prevConfig.temperature ?? prevParams.temperature))
              ? Number(prevConfig.temperature ?? prevParams.temperature)
              : def.config.temperature,
            maxTokens: Number.isFinite(Number(prevConfig.maxTokens ?? prevParams.maxTokens))
              ? Number(prevConfig.maxTokens ?? prevParams.maxTokens)
              : def.config.maxTokens,
            systemInstructions:
              typeof (prevConfig.systemInstructions ?? prev.systemInstructions) === 'string'
                ? (prevConfig.systemInstructions ?? prev.systemInstructions)
                : def.config.systemInstructions,
          },
          parameters: prevParams,
          rateLimit: prevRateLimit,
          capabilities: Array.isArray(prev.capabilities) ? prev.capabilities : def.capabilities,
          mcpServers: Array.isArray(prev.mcpServers) ? prev.mcpServers : def.mcpServers,
          skills: Array.isArray(prev.skills) ? prev.skills : def.skills,
          plugins: Array.isArray(prev.plugins) ? prev.plugins : def.plugins,
          logs: Array.isArray(prev.logs) ? prev.logs : def.logs,
        };
        return this.sanitizeBot(merged);
      }

      // Migrate legacy agent entry (antigravity/claude-code/codex/ollama) cleanly to canonical SHADOW bot
      const migrated = {
        ...def,
        executionMode: normalizeExecutionMode(prev.executionMode, def.executionMode),
        rateLimitUntil: prevRateLimitUntil,
        metrics: {
          requestsTotal: Number.isFinite(Number(prevMetrics.requestsTotal)) ? Number(prevMetrics.requestsTotal) : 0,
          requestsRemaining: Number.isFinite(Number(prevMetrics.requestsRemaining))
            ? Number(prevMetrics.requestsRemaining)
            : def.metrics.requestsRemaining,
          requestsLimit: Number.isFinite(Number(prevMetrics.requestsLimit))
            ? Number(prevMetrics.requestsLimit)
            : def.metrics.requestsLimit,
          tokensUsed: Number.isFinite(Number(prevMetrics.tokensUsed)) ? Number(prevMetrics.tokensUsed) : 0,
          tokensLimit: Number.isFinite(Number(prevMetrics.tokensLimit))
            ? Number(prevMetrics.tokensLimit)
            : def.metrics.tokensLimit,
          errorCount: Number.isFinite(Number(prevMetrics.errorCount)) ? Number(prevMetrics.errorCount) : 0,
          loadPct: Number.isFinite(Number(prevMetrics.loadPct)) ? Number(prevMetrics.loadPct) : 0,
        },
        config: {
          ...def.config,
          temperature: Number.isFinite(Number(prevConfig.temperature ?? prevParams.temperature))
            ? Number(prevConfig.temperature ?? prevParams.temperature)
            : def.config.temperature,
          maxTokens: Number.isFinite(Number(prevConfig.maxTokens ?? prevParams.maxTokens))
            ? Number(prevConfig.maxTokens ?? prevParams.maxTokens)
            : def.config.maxTokens,
        },
        logs: [
          {
            ts: new Date().toISOString(),
            level: 'info',
            message: `Migrated legacy state entry "${prev.id}" to SHADOW OS bot "${def.id}".`,
          },
          ...(Array.isArray(prev.logs) ? prev.logs.slice(0, 20) : []),
        ],
      };
      return this.sanitizeBot(migrated);
    });

    // Hydrate run checkpoints from runs/<id>.json if newer and migrate legacy step IDs
    const rawRuns = Array.isArray(saved.runs) ? saved.runs : [];
    const runs = rawRuns
      .filter((run) => isPlainObject(run) && typeof run.id === 'string' && /^[a-zA-Z0-9_-]+$/.test(run.id))
      .map((run) => {
        const runPath = this.getRunPath(run.id);
        const checkpoint = this.readJsonSafe(runPath, null);
        const r = isPlainObject(checkpoint) ? checkpoint : run;
        if (Array.isArray(r.steps)) {
          r.steps = r.steps
            .filter((step) => isPlainObject(step))
            .map((step) => {
              const canonicalAssigned =
                resolveLegacyId(step.assignedAgentId) ||
                resolveLegacyId(step.agentId) ||
                resolveLegacyId(step.botId);
              const canonicalAgentId =
                step.agentId !== undefined
                  ? resolveLegacyId(step.agentId)
                  : canonicalAssigned;
              const canonicalBotId =
                step.botId !== undefined
                  ? resolveLegacyId(step.botId)
                  : canonicalAssigned;
              return {
                ...step,
                ...(canonicalAssigned ? { assignedAgentId: canonicalAssigned } : {}),
                ...(canonicalAgentId ? { agentId: canonicalAgentId } : {}),
                ...(canonicalBotId ? { botId: canonicalBotId } : {}),
              };
            });
        } else {
          r.steps = [];
        }
        const rawStepIdx = Number(r.currentStepIndex);
        r.currentStepIndex = Number.isFinite(rawStepIdx)
          ? Math.max(0, Math.min(Math.trunc(rawStepIdx), r.steps.length))
          : 0;
        r.targetRepoIds = Array.isArray(r.targetRepoIds)
          ? r.targetRepoIds.filter((id) => typeof id === 'string')
          : [];
        if (isPlainObject(r.rateLimit) && r.rateLimit.agentId) {
          r.rateLimit = {
            ...r.rateLimit,
            agentId: resolveLegacyId(r.rateLimit.agentId),
          };
        }
        if (fs.existsSync(runPath)) {
          this.savedRunStamps.set(r.id, this.getRunStamp(r));
        }
        return r;
      });

    return {
      version: 2,
      updatedAt: typeof saved.updatedAt === 'string' ? saved.updatedAt : new Date().toISOString(),
      bots: mergedBots,
      agents: mergedBots,
      antigravity: this.sanitizeAntigravity(saved.antigravity),
      capabilities: this.sanitizeCapabilitiesState(saved.capabilities),
      engine: isPlainObject(saved.engine) ? saved.engine : null,
      repos: Array.isArray(saved.repos) ? saved.repos : [],
      runs,
      commandQueue: Array.isArray(saved.commandQueue) ? saved.commandQueue : [],
      activeRunId: typeof saved.activeRunId === 'string' ? saved.activeRunId : (runs[0]?.id ?? null),
      apps: Array.isArray(saved.apps) ? saved.apps : [],
      localEnvironment: isPlainObject(saved.localEnvironment)
        ? saved.localEnvironment
        : {
            hostname: os.hostname(),
            platform: process.platform,
            nodeVersion: process.version,
          },
    };
  }

  getRunPath(runId) {
    const raw = String(runId ?? '');
    if (!raw || raw.includes('\0')) {
      throw Object.assign(new Error('Invalid run ID.'), { statusCode: 400 });
    }
    const safeId = raw.replace(/[^a-zA-Z0-9_-]/g, '');
    if (!safeId || safeId !== raw) {
      throw Object.assign(new Error('Invalid run ID.'), { statusCode: 400 });
    }
    return path.join(this.runsDir, `${safeId}.json`);
  }

  getRunStamp(run) {
    return JSON.stringify({
      status: run?.status || null,
      currentStepIndex: run?.currentStepIndex ?? 0,
      updatedAt: run?.updatedAt || null,
      steps: Array.isArray(run?.steps) ? run.steps.map((s) => `${s.id}:${s.status}`) : [],
      rateLimit: run?.rateLimit?.resumeAt || null,
      launchable: run?.launchableApp?.status || null,
    });
  }

  saveRunCheckpoint(run) {
    if (!run || !run.id) return;
    this.writeJsonAtomic(this.getRunPath(run.id), {
      ...run,
      checkpointSavedAt: new Date().toISOString(),
    });
    this.savedRunStamps.set(run.id, this.getRunStamp(run));
  }

  saveState(state, options = {}) {
    const rawBots = state.bots || state.agents || [];
    const sanitizedBots = rawBots.map((bot) => this.sanitizeBot(bot));
    const sanitizedAntigravity = this.sanitizeAntigravity(state.antigravity);
    const sanitizedCapabilities = this.sanitizeCapabilitiesState(state.capabilities);
    const snapshot = {
      ...state,
      version: 2,
      bots: sanitizedBots,
      agents: sanitizedBots,
      antigravity: sanitizedAntigravity,
      capabilities: sanitizedCapabilities,
      runs: Array.isArray(state.runs) ? state.runs : [],
      repos: Array.isArray(state.repos) ? state.repos : [],
      apps: Array.isArray(state.apps) ? state.apps : [],
      commandQueue: Array.isArray(state.commandQueue) ? state.commandQueue : [],
      updatedAt: new Date().toISOString(),
    };
    delete snapshot.secrets;

    this.writeJsonAtomic(this.stateFile, {
      ...snapshot,
      secrets: this.secrets,
    });

    if (options.skipRunCheckpoints) {
      return snapshot;
    }

    if (options.dirtyRunId) {
      const dirtyRun = snapshot.runs.find((r) => r.id === options.dirtyRunId);
      if (dirtyRun) {
        this.saveRunCheckpoint(dirtyRun);
      }
      return snapshot;
    }

    for (const run of snapshot.runs) {
      if (!run || !run.id) continue;
      const stamp = this.getRunStamp(run);
      if (options.forceRunCheckpoints || this.savedRunStamps.get(run.id) !== stamp) {
        this.saveRunCheckpoint(run);
      }
    }
    return snapshot;
  }
}
