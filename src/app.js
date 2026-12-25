import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { StateStore } from './store.js';
import { AgentManager, RateLimitError } from './agents.js';
import { RepoManager } from './repos.js';
import { AppLauncher } from './launcher.js';
import { Orchestrator } from './orchestrator.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PUBLIC_DIR = path.resolve(__dirname, '..', 'public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.txt': 'text/plain; charset=utf-8',
};

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendFile(res, filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  res.writeHead(200, {
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
  });
  fs.createReadStream(filePath).pipe(res);
}

async function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 1024 * 1024) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      if (!tooLarge) {
        chunks.push(chunk);
      }
    });
    req.on('end', () => {
      if (tooLarge) {
        return reject(Object.assign(new Error('Request body too large.'), { statusCode: 413 }));
      }
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        const parsed = JSON.parse(raw);
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
          return reject(Object.assign(new Error('Invalid JSON object body.'), { statusCode: 400 }));
        }
        resolve(parsed);
      } catch {
        reject(Object.assign(new Error('Invalid JSON request body.'), { statusCode: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function safeResolveWithin(rootDir, relativePath) {
  const cleanRel = String(relativePath || '').replace(/^\/+/, '');
  const resolvedRoot = path.resolve(rootDir);
  const resolved = path.resolve(resolvedRoot, cleanRel);
  if (resolved !== resolvedRoot && !resolved.startsWith(resolvedRoot + path.sep)) {
    return null;
  }
  return resolved;
}

function hasRawTraversal(rawUrl) {
  const rawPath = String(rawUrl || '/').split(/[?#]/, 1)[0];
  const segments = rawPath.split(/[/\\]|%2f|%5c/i);
  return segments.some((seg) => seg.replace(/%2e/gi, '.') === '..');
}

/**
 * Create an initialized SHADOW OS HTTP server and orchestrator instance.
 */
export async function createOrchestratorServer({
  dataDir = path.resolve(process.cwd(), 'data'),
  reposDir = path.resolve(process.cwd(), 'managed-repos'),
  appsDir = path.resolve(process.cwd(), 'generated-apps'),
  publicDir = DEFAULT_PUBLIC_DIR,
  ollamaHost = process.env.OLLAMA_HOST || 'http://127.0.0.1:11434',
  museEndpoint = process.env.MUSE_ENDPOINT || process.env.MUSE_API_URL || '',
  host = process.env.HOST || '127.0.0.1',
  port = Number(process.env.PORT || 3000),
  fetchImpl = globalThis.fetch,
  execFileImpl = undefined,
  openJarvisBridge = null,
  enableOpenJarvisDaemon = fetchImpl === globalThis.fetch && !execFileImpl && process.env.SHADOW_OPENJARVIS_AUTOSTART !== '0',
} = {}) {
  const store = new StateStore(dataDir);
  const agentManager = new AgentManager({
    ollamaHost,
    museEndpoint,
    fetchImpl,
    ...(execFileImpl ? { execFileImpl } : {}),
    getApiKey: (botId) => store.getSecretApiKey(botId),
  });
  const repoManager = new RepoManager(reposDir);
  const appLauncher = new AppLauncher(appsDir);
  const orchestrator = new Orchestrator({
    store,
    agentManager,
    repoManager,
    appLauncher,
    openJarvisBridge,
    enableOpenJarvisDaemon,
    host,
    port,
  });
  await orchestrator.init();

  const server = http.createServer(async (req, res) => {
    if (hasRawTraversal(req.url)) {
      return sendJson(res, 404, { error: 'Not found.' });
    }
    let url;
    try {
      url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    } catch {
      try {
        url = new URL(req.url || '/', 'http://localhost');
      } catch {
        return sendJson(res, 400, { error: 'Invalid request URL.' });
      }
    }
    let pathname;
    try {
      pathname = decodeURIComponent(url.pathname);
    } catch {
      return sendJson(res, 400, { error: 'Invalid URL encoding.' });
    }
    if (pathname.split(/[/\\]/).some((seg) => seg === '..')) {
      return sendJson(res, 404, { error: 'Not found.' });
    }
    if (pathname.length > 1 && pathname.startsWith('/api/') && pathname.endsWith('/')) {
      pathname = pathname.slice(0, -1);
    }
    const method = req.method || 'GET';

    try {
      // SSE Live Events
      if (method === 'GET' && pathname === '/api/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
        });
        res.write('retry: 2000\n\n');
        orchestrator.subscribe(res);
        return;
      }

      // Health & State
      if (method === 'GET' && pathname === '/api/health') {
        return sendJson(res, 200, {
          ok: true,
          os: 'SHADOW OS',
          time: new Date().toISOString(),
          uptimeSec: Math.round(process.uptime()),
          runtimeInfo: orchestrator.agentManager.runtimeInfo,
        });
      }

      if (method === 'GET' && pathname === '/api/state') {
        return sendJson(res, 200, orchestrator.getPublicState());
      }

      // CS Core Engine Telemetry, DAG Scheduler, Context Packer & Hash-Chained Ledger
      if (method === 'GET' && pathname === '/api/engine/telemetry') {
        return sendJson(res, 200, { ok: true, ...orchestrator.getEngineTelemetry() });
      }

      if (method === 'POST' && pathname === '/api/engine/dag/analyze') {
        const body = await readJsonBody(req);
        return sendJson(res, 200, { ok: true, analysis: orchestrator.analyzeTaskDag(body.nodes) });
      }

      if (method === 'POST' && pathname === '/api/engine/dag/execute') {
        const body = await readJsonBody(req);
        const out = await orchestrator.executeTaskDag({
          nodes: body.nodes,
          maxConcurrency: body.maxConcurrency,
        });
        return sendJson(res, 200, { ok: true, ...out, state: orchestrator.getPublicState() });
      }

      if (method === 'POST' && pathname === '/api/engine/context/pack') {
        const body = await readJsonBody(req);
        return sendJson(res, 200, {
          ok: true,
          packed: orchestrator.packContext({ items: body.items, maxTokens: body.maxTokens }),
        });
      }

      if (method === 'GET' && pathname === '/api/engine/ledger/verify') {
        return sendJson(res, 200, { ok: true, ...orchestrator.ledger.verifyIntegrity() });
      }

      if (method === 'POST' && pathname === '/api/runtime/probe') {
        const info = await orchestrator.agentManager.probeRuntime(
          orchestrator.state.bots,
          orchestrator.getCapabilities(),
          orchestrator.state.antigravity
        );
        orchestrator.persist();
        const bots = orchestrator.getSanitizedBots();
        return sendJson(res, 200, {
          runtimeInfo: info,
          bots,
          agents: bots,
          antigravity: orchestrator.sanitizeBot(orchestrator.state.antigravity),
          capabilities: orchestrator.getCapabilities(),
        });
      }

      // Capabilities, Backends (Claude Code / Cortex / ASMOSS), J-Router, Voice & Obsidian
      if (method === 'GET' && pathname === '/api/capabilities') {
        return sendJson(res, 200, {
          capabilities: orchestrator.getCapabilities(),
          runtimeInfo: orchestrator.agentManager.runtimeInfo,
        });
      }

      if (method === 'PATCH' && pathname === '/api/capabilities') {
        const body = await readJsonBody(req);
        const capabilities = await orchestrator.updateCapabilities(body);
        return sendJson(res, 200, { capabilities, state: orchestrator.getPublicState() });
      }

      if (method === 'POST' && pathname === '/api/capabilities/reset') {
        const capabilities = await orchestrator.resetCapabilities();
        return sendJson(res, 200, { capabilities, state: orchestrator.getPublicState() });
      }

      if (method === 'POST' && pathname === '/api/router/dispatch') {
        const body = await readJsonBody(req);
        const data = await orchestrator.dispatchViaRouter({
          prompt: body.prompt,
          target: body.target || 'j',
          mode: body.mode !== undefined ? body.mode : null,
          systemPrompt: body.systemPrompt !== undefined ? body.systemPrompt : null,
          obsidianNotePath: body.obsidianNotePath || null,
        });
        return sendJson(res, 200, data);
      }

      // Obsidian Vault Integration
      if (method === 'GET' && pathname === '/api/obsidian/notes') {
        const q = url.searchParams.get('q') || '';
        const limit = Number(url.searchParams.get('limit') || 40);
        return sendJson(res, 200, orchestrator.scanObsidian(q, limit));
      }

      if (method === 'GET' && pathname === '/api/obsidian/note') {
        const notePath = url.searchParams.get('path') || '';
        return sendJson(res, 200, orchestrator.readObsidian(notePath));
      }

      if (method === 'POST' && pathname === '/api/obsidian/save') {
        const body = await readJsonBody(req);
        return sendJson(res, 201, orchestrator.saveObsidian(body));
      }

      // Voice Endpoints (OpenAI Live Voice Realtime Session & Speech Synthesis)
      if (method === 'POST' && pathname === '/api/voice/openai/session') {
        const session = await orchestrator.agentManager.createOpenAiRealtimeSession({
          capabilities: orchestrator.getCapabilities(),
        });
        return sendJson(res, 200, { session });
      }

      if (method === 'POST' && pathname === '/api/voice/speak') {
        const body = await readJsonBody(req);
        const caps = orchestrator.getCapabilities();
        const audio = await orchestrator.agentManager.synthesizeSpeech({
          text: body.text,
          engine: body.engine || caps.voice?.activeEngine || 'local',
          capabilities: caps,
        });
        return sendJson(res, 200, audio);
      }

      // Canonical 4-Bot Control Plane Endpoints (match /broadcast BEFORE /:id/*)
      if (method === 'POST' && pathname === '/api/bots/broadcast') {
        const body = await readJsonBody(req);
        if (body.botIds !== undefined && body.botIds !== null) {
          if (!Array.isArray(body.botIds) || body.botIds.some((id) => typeof id !== 'string')) {
            return sendJson(res, 400, { error: 'botIds must be an array of bot IDs.' });
          }
        }
        const data = await orchestrator.broadcastPrompt({
          prompt: body.prompt,
          botIds: body.botIds ?? null,
          mode: body.mode !== undefined ? body.mode : null,
          systemPrompt: body.systemPrompt !== undefined ? body.systemPrompt : null,
        });
        return sendJson(res, 200, data);
      }

      let match;
      if ((match = pathname.match(/^\/api\/bots\/([^/]+)\/prompt$/)) && method === 'POST') {
        const body = await readJsonBody(req);
        const data = await orchestrator.promptBot(match[1], {
          prompt: body.prompt,
          mode: body.mode !== undefined ? body.mode : null,
          systemPrompt: body.systemPrompt !== undefined ? body.systemPrompt : null,
        });
        return sendJson(res, 200, data);
      }

      if ((match = pathname.match(/^\/api\/bots\/([^/]+)\/config$/)) && method === 'PATCH') {
        const body = await readJsonBody(req);
        const bot = orchestrator.updateBotConfig(match[1], body);
        return sendJson(res, 200, { bot, state: orchestrator.getPublicState() });
      }

      if ((match = pathname.match(/^\/api\/bots\/([^/]+)\/action$/)) && method === 'POST') {
        const body = await readJsonBody(req);
        const data = await orchestrator.performBotAction(match[1], {
          action: body.action,
          resetAfterMs: body.resetAfterMs ?? null,
        });
        return sendJson(res, 200, data);
      }

      // Orchestration Runs
      if (method === 'POST' && pathname === '/api/runs') {
        const body = await readJsonBody(req);
        let stepDelayMs = 450;
        if (body.stepDelayMs !== undefined && body.stepDelayMs !== null) {
          if (typeof body.stepDelayMs !== 'number' || !Number.isFinite(body.stepDelayMs) || body.stepDelayMs < 0) {
            return sendJson(res, 400, { error: 'stepDelayMs must be a non-negative finite number.' });
          }
          stepDelayMs = body.stepDelayMs;
        }
        const run = await orchestrator.startRun({
          goal: body.goal,
          targetRepoIds: Array.isArray(body.targetRepoIds) ? body.targetRepoIds : [],
          simulateLimitOnStep: body.simulateLimitOnStep ?? null,
          stepDelayMs,
        });
        return sendJson(res, 201, { run });
      }

      if ((match = pathname.match(/^\/api\/runs\/([^/]+)\/(pause|resume|simulate-limit|launch)$/)) && method === 'POST') {
        const [, runId, action] = match;
        const body = await readJsonBody(req);
        if (action === 'pause') {
          return sendJson(res, 200, { run: orchestrator.pauseRun(runId) });
        }
        if (action === 'resume') {
          const run = await orchestrator.resumeRun(runId);
          return sendJson(res, 200, { run });
        }
        if (action === 'simulate-limit') {
          const run = orchestrator.triggerRateLimit(runId, {
            agentId: body.agentId !== undefined ? body.agentId : null,
            retryAfterMs: body.retryAfterMs !== undefined ? body.retryAfterMs : 8000,
            reason: body.reason || null,
          });
          return sendJson(res, 200, { run });
        }
        if (action === 'launch') {
          const app = orchestrator.launchApp(runId);
          return sendJson(res, 200, { app });
        }
      }

      // Agent Inspector Compatibility Routes (all bot objects sanitized)
      if ((match = pathname.match(/^\/api\/agents\/([^/]+)$/)) && method === 'PATCH') {
        const body = await readJsonBody(req);
        const bot = orchestrator.updateAgentInstructions(match[1], body);
        return sendJson(res, 200, { agent: bot, bot });
      }

      if ((match = pathname.match(/^\/api\/agents\/([^/]+)\/mcp$/)) && method === 'POST') {
        const body = await readJsonBody(req);
        const bot = orchestrator.addMcpServer(match[1], body);
        return sendJson(res, 201, { agent: bot, bot });
      }

      if ((match = pathname.match(/^\/api\/agents\/([^/]+)\/mcp\/([^/]+)\/toggle$/)) && method === 'POST') {
        const bot = orchestrator.toggleMcpServer(match[1], match[2]);
        return sendJson(res, 200, { agent: bot, bot });
      }

      if ((match = pathname.match(/^\/api\/agents\/([^/]+)\/skills$/)) && method === 'POST') {
        const body = await readJsonBody(req);
        const bot = orchestrator.addSkill(match[1], body);
        return sendJson(res, 201, { agent: bot, bot });
      }

      if ((match = pathname.match(/^\/api\/agents\/([^/]+)\/skills\/([^/]+)\/toggle$/)) && method === 'POST') {
        const bot = orchestrator.toggleSkill(match[1], match[2]);
        return sendJson(res, 200, { agent: bot, bot });
      }

      if ((match = pathname.match(/^\/api\/agents\/([^/]+)\/plugins\/([^/]+)\/toggle$/)) && method === 'POST') {
        const bot = orchestrator.togglePlugin(match[1], match[2]);
        return sendJson(res, 200, { agent: bot, bot });
      }

      if ((match = pathname.match(/^\/api\/agents\/([^/]+)\/test$/)) && method === 'POST') {
        const body = await readJsonBody(req);
        const data = await orchestrator.promptBot(match[1], {
          prompt: body.prompt === undefined ? 'Run diagnostic check' : body.prompt,
          mode: body.mode !== undefined ? body.mode : null,
          systemPrompt: body.systemPrompt !== undefined ? body.systemPrompt : null,
        });
        return sendJson(res, 200, {
          result: { ...data.result, response: data.result.output },
          bot: data.bot,
        });
      }

      if ((match = pathname.match(/^\/api\/agents\/([^/]+)\/simulate-limit$/)) && method === 'POST') {
        const body = await readJsonBody(req);
        const bot = orchestrator.setAgentForceRateLimit(match[1], body.enabled !== false);
        return sendJson(res, 200, { agent: bot, bot });
      }

      // Multi-Repo GitHub Dashboard API
      if (method === 'POST' && pathname === '/api/repos/clone') {
        const body = await readJsonBody(req);
        const repo = await orchestrator.cloneRepo(body.repoUrl);
        return sendJson(res, 201, { repo });
      }

      if ((match = pathname.match(/^\/api\/repos\/([^/]+)\/pull$/)) && method === 'POST') {
        const repo = await orchestrator.pullRepo(match[1]);
        return sendJson(res, 200, { repo });
      }

      if ((match = pathname.match(/^\/api\/repos\/([^/]+)\/files$/)) && method === 'GET') {
        const repo = orchestrator.state.repos.find((r) => r.id === match[1]);
        if (!repo) return sendJson(res, 404, { error: 'Repository not found.' });
        const entries = fs.existsSync(repo.localPath)
          ? fs.readdirSync(repo.localPath, { withFileTypes: true })
              .filter((e) => e.name !== '.git')
              .map((e) => ({ name: e.name, type: e.isDirectory() ? 'dir' : 'file' }))
          : [];
        return sendJson(res, 200, { repo, entries });
      }

      if ((match = pathname.match(/^\/api\/repos\/([^/]+)$/)) && method === 'DELETE') {
        const removed = orchestrator.deleteRepo(match[1]);
        return sendJson(res, 200, { removed });
      }

      // OpenJarvis Full Integration API
      if (pathname === '/api/openjarvis/status' && method === 'GET') {
        const status = await orchestrator.openJarvis.probeStatus();
        return sendJson(res, 200, { openjarvis: status });
      }

      if ((match = pathname.match(/^\/api\/openjarvis\/daemon\/(start|stop|restart|doctor)$/)) && method === 'POST') {
        const action = match[1];
        if (action === 'doctor') {
          const result = await orchestrator.openJarvis.runCli(['doctor', '--json']);
          return sendJson(res, 200, { result });
        }
        const body = await readJsonBody(req);
        const status =
          action === 'start'
            ? await orchestrator.openJarvis.startDaemon(body)
            : action === 'stop'
              ? await orchestrator.openJarvis.stopDaemon()
              : await orchestrator.openJarvis.restartDaemon(body);
        await orchestrator.agentManager.probeRuntime(
          orchestrator.state.bots,
          orchestrator.getCapabilities(),
          orchestrator.state.antigravity
        );
        orchestrator.persist({ skipRunCheckpoints: true });
        return sendJson(res, 200, { openjarvis: status, state: orchestrator.getPublicState() });
      }

      if (pathname === '/api/openjarvis/chat' && method === 'POST') {
        const body = await readJsonBody(req);
        const result = await orchestrator.agentManager.dispatchOpenJarvis({
          prompt: body.prompt,
          agent: body.agent || null,
          model: body.model || null,
          systemPrompt: body.systemPrompt || '',
          capabilities: orchestrator.getCapabilities(),
        });
        return sendJson(res, 200, { result, openjarvis: orchestrator.openJarvis.getPublicStatus() });
      }

      if (pathname === '/api/openjarvis/research' && method === 'POST') {
        const body = await readJsonBody(req);
        await orchestrator.openJarvis.ensureOnline();
        const research = await orchestrator.openJarvis.deepResearch(body);
        return sendJson(res, 200, { research });
      }

      if (pathname === '/api/openjarvis/models' && method === 'GET') {
        return sendJson(res, 200, await orchestrator.openJarvis.getModels());
      }

      if (pathname === '/api/openjarvis/models/pull' && method === 'POST') {
        const body = await readJsonBody(req);
        return sendJson(res, 200, await orchestrator.openJarvis.pullModel(body.model));
      }

      if ((match = pathname.match(/^\/api\/openjarvis\/models\/(.+)$/)) && method === 'DELETE') {
        return sendJson(res, 200, await orchestrator.openJarvis.deleteModel(match[1]));
      }

      if (pathname === '/api/openjarvis/telemetry' && method === 'GET') {
        return sendJson(res, 200, await orchestrator.openJarvis.getTelemetry());
      }

      if (pathname === '/api/openjarvis/telemetry/reset' && method === 'POST') {
        return sendJson(res, 200, await orchestrator.openJarvis.resetTelemetry());
      }

      if (pathname === '/api/openjarvis/budget' && method === 'PUT') {
        const body = await readJsonBody(req);
        return sendJson(res, 200, await orchestrator.openJarvis.updateBudget(body));
      }

      if (pathname === '/api/openjarvis/memory' && method === 'GET') {
        return sendJson(res, 200, await orchestrator.openJarvis.getMemoryOverview());
      }

      if (pathname === '/api/openjarvis/memory/store' && method === 'POST') {
        const body = await readJsonBody(req);
        return sendJson(res, 201, await orchestrator.openJarvis.storeMemory(body));
      }

      if (pathname === '/api/openjarvis/memory/search' && method === 'POST') {
        const body = await readJsonBody(req);
        return sendJson(res, 200, await orchestrator.openJarvis.searchMemory(body));
      }

      if (pathname === '/api/openjarvis/memory/index' && method === 'POST') {
        const body = await readJsonBody(req);
        return sendJson(res, 200, await orchestrator.openJarvis.indexMemory({ targetPath: body.path || process.cwd() }));
      }

      if (pathname === '/api/openjarvis/ingest' && method === 'POST') {
        const body = await readJsonBody(req);
        return sendJson(res, 200, await orchestrator.openJarvis.ingestText(body));
      }

      if (pathname === '/api/openjarvis/agents' && method === 'GET') {
        return sendJson(res, 200, await orchestrator.openJarvis.listManagedAgents());
      }

      if (pathname === '/api/openjarvis/agents' && method === 'POST') {
        const body = await readJsonBody(req);
        return sendJson(res, 201, await orchestrator.openJarvis.createManagedAgent(body));
      }

      if ((match = pathname.match(/^\/api\/openjarvis\/agents\/([^/]+)$/)) && method === 'GET') {
        return sendJson(res, 200, await orchestrator.openJarvis.getManagedAgentState(match[1]));
      }

      if ((match = pathname.match(/^\/api\/openjarvis\/agents\/([^/]+)$/)) && method === 'DELETE') {
        return sendJson(res, 200, await orchestrator.openJarvis.deleteManagedAgent(match[1]));
      }

      if ((match = pathname.match(/^\/api\/openjarvis\/agents\/([^/]+)\/(run|pause|resume|recover)$/)) && method === 'POST') {
        return sendJson(res, 200, await orchestrator.openJarvis.controlManagedAgent(match[1], match[2]));
      }

      if ((match = pathname.match(/^\/api\/openjarvis\/agents\/([^/]+)\/tasks$/)) && method === 'POST') {
        const body = await readJsonBody(req);
        return sendJson(res, 201, await orchestrator.openJarvis.createManagedAgentTask(match[1], body.description));
      }

      if ((match = pathname.match(/^\/api\/openjarvis\/agents\/([^/]+)\/messages$/)) && method === 'POST') {
        const body = await readJsonBody(req);
        return sendJson(res, 200, await orchestrator.openJarvis.messageManagedAgent(match[1], body.content, body.mode || 'immediate'));
      }

      if (pathname === '/api/openjarvis/traces' && method === 'GET') {
        const limit = Number(url.searchParams.get('limit') || 25);
        return sendJson(res, 200, await orchestrator.openJarvis.listTraces(limit));
      }

      if ((match = pathname.match(/^\/api\/openjarvis\/traces\/([^/]+)$/)) && method === 'GET') {
        return sendJson(res, 200, await orchestrator.openJarvis.getTrace(match[1]));
      }

      if (pathname === '/api/openjarvis/feedback' && method === 'POST') {
        const body = await readJsonBody(req);
        return sendJson(res, 201, await orchestrator.openJarvis.submitFeedback(body));
      }

      if (pathname === '/api/openjarvis/learning' && method === 'GET') {
        return sendJson(res, 200, await orchestrator.openJarvis.getLearningAndOptimize());
      }

      if (pathname === '/api/openjarvis/optimize/runs' && method === 'POST') {
        const body = await readJsonBody(req);
        return sendJson(res, 201, await orchestrator.openJarvis.startOptimizeRun(body));
      }

      if (pathname === '/api/openjarvis/catalog' && method === 'GET') {
        return sendJson(res, 200, await orchestrator.openJarvis.getCapabilitiesCatalog());
      }

      if ((match = pathname.match(/^\/api\/openjarvis\/connectors\/([^/]+)\/(connect|disconnect|sync)$/)) && method === 'POST') {
        const body = await readJsonBody(req);
        return sendJson(res, 200, await orchestrator.openJarvis.connectorAction(match[1], match[2], body));
      }

      if (pathname === '/api/openjarvis/channels/send' && method === 'POST') {
        const body = await readJsonBody(req);
        return sendJson(res, 200, await orchestrator.openJarvis.sendChannelMessage(body));
      }

      if (pathname === '/api/openjarvis/digest' && method === 'GET') {
        return sendJson(res, 200, await orchestrator.openJarvis.getDigest());
      }

      if (pathname === '/api/openjarvis/digest/generate' && method === 'POST') {
        return sendJson(res, 200, await orchestrator.openJarvis.generateDigest());
      }

      if (pathname === '/api/openjarvis/security' && method === 'GET') {
        return sendJson(res, 200, await orchestrator.openJarvis.getSecurityAndApprovals());
      }

      if ((match = pathname.match(/^\/api\/openjarvis\/approvals\/([^/]+)\/(approve|deny)$/)) && method === 'POST') {
        return sendJson(res, 200, await orchestrator.openJarvis.decideApproval(match[1], match[2]));
      }

      if (pathname === '/api/openjarvis/speech/health' && method === 'GET') {
        return sendJson(res, 200, await orchestrator.openJarvis.getSpeechHealth());
      }

      if (pathname === '/api/openjarvis/speech/synthesize' && method === 'POST') {
        const body = await readJsonBody(req);
        return sendJson(res, 200, await orchestrator.openJarvis.synthesizeSpeech(body));
      }

      if (pathname === '/api/openjarvis/speech/transcribe' && method === 'POST') {
        const body = await readJsonBody(req);
        return sendJson(res, 200, await orchestrator.openJarvis.transcribeAudio(body));
      }

      if (pathname === '/api/openjarvis/cli' && method === 'POST') {
        const body = await readJsonBody(req);
        const result = await orchestrator.openJarvis.runCli(body.args);
        return sendJson(res, 200, { result });
      }

      // One-Click App Preview Routes
      if ((match = pathname.match(/^\/preview\/([^/]+)(?:\/(.*))?$/)) && method === 'GET') {
        const filePath = orchestrator.appLauncher.resolvePreviewFile(match[1], match[2] || 'index.html');
        if (!filePath) return sendJson(res, 404, { error: 'Generated app preview not found.' });
        return sendFile(res, filePath);
      }

      // Static Frontend Assets
      if (method === 'GET' && !pathname.startsWith('/api/') && pathname !== '/preview' && !pathname.startsWith('/preview/')) {
        if (pathname !== '/' && pathname.endsWith('/')) {
          return sendJson(res, 404, { error: 'Not found.' });
        }
        const target = pathname === '/' ? 'index.html' : pathname.slice(1);
        const fullPath = safeResolveWithin(publicDir, target);
        if (fullPath && fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
          return sendFile(res, fullPath);
        }
        if (path.extname(pathname)) {
          return sendJson(res, 404, { error: 'Not found.' });
        }
        const fallbackIndex = path.join(publicDir, 'index.html');
        if (fs.existsSync(fallbackIndex)) {
          return sendFile(res, fallbackIndex);
        }
      }

      return sendJson(res, 404, { error: `Route not found: ${method} ${pathname}` });
    } catch (err) {
      if (err instanceof RateLimitError || err.statusCode === 429) {
        return sendJson(res, 429, {
          error: err.message,
          retryAfterMs: err.retryAfterMs || 12000,
          botId: err.agentId || err.botId || null,
        });
      }
      const status = Number.isInteger(err.statusCode)
        ? err.statusCode
        : /not found/i.test(err.message)
          ? 404
          : /required|invalid|unsupported|format|large|allowed|must include|empty|missing|unknown|paused/i.test(err.message)
            ? 400
            : 500;
      return sendJson(res, status, { error: err.message });
    }
  });

  server.on('listening', () => {
    const addr = server.address();
    if (addr && typeof addr === 'object') {
      orchestrator.setServerAddress({ host: addr.address, port: addr.port });
    }
  });

  const originalClose = server.close.bind(server);
  server.close = (cb) => {
    orchestrator.shutdown();
    return originalClose(cb);
  };

  return { server, orchestrator };
}
