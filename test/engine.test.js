import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';

import { analyzeDag, executeDag } from '../src/engine/dag.js';
import { BanditRouter, classifyPromptTask, estimateResponseConfidence } from '../src/engine/router.js';
import {
  BREAKER_STATES,
  CircuitBreaker,
  ResilienceManager,
  TokenBucket,
  computeFullJitterBackoffMs,
} from '../src/engine/resilience.js';
import { ContentAddressableCache, packContextBudget } from '../src/engine/context.js';
import { ExecutionLedger } from '../src/engine/ledger.js';
import { createOrchestratorServer } from '../src/app.js';

function invokeServer(server, method, urlPath, body = null) {
  return new Promise((resolve) => {
    const rawBody = body !== null ? JSON.stringify(body) : null;
    const req = new Readable({
      read() {
        if (rawBody) this.push(Buffer.from(rawBody, 'utf8'));
        this.push(null);
      },
    });
    req.method = method;
    req.url = urlPath;
    req.headers = {
      host: '127.0.0.1:3000',
      ...(rawBody ? { 'content-type': 'application/json' } : {}),
    };
    req.socket = { remoteAddress: '127.0.0.1' };

    const chunks = [];
    let status = 200;
    const res = new Writable({
      write(chunk, _enc, cb) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        cb();
      },
    });
    res.setHeader = () => {};
    res.getHeader = () => undefined;
    res.writeHead = (code) => {
      status = code;
      return res;
    };
    res.on('finish', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      resolve({ status, json: JSON.parse(text) });
    });
    server.emit('request', req, res);
  });
}

test('DAG Scheduler: Kahn topological waves, Critical Path Method (CPM), slack, and cycle witness', async () => {
  const analysis = analyzeDag([
    { id: 'plan', durationMs: 100, deps: [] },
    { id: 'claude-core', durationMs: 400, deps: ['plan'] },
    { id: 'gpt-api', durationMs: 150, deps: ['plan'] },
    { id: 'gemini-research', durationMs: 250, deps: ['plan'] },
    { id: 'grok-verify', durationMs: 120, deps: ['claude-core', 'gpt-api', 'gemini-research'] },
  ]);

  assert.equal(analysis.valid, true);
  assert.deepEqual(analysis.waves, [
    ['plan'],
    ['claude-core', 'gpt-api', 'gemini-research'],
    ['grok-verify'],
  ]);
  assert.deepEqual(analysis.criticalPath, ['plan', 'claude-core', 'grok-verify']);
  assert.equal(analysis.criticalDurationMs, 620);
  assert.equal(analysis.serialDurationMs, 1020);
  assert.ok(analysis.theoreticalSpeedup > 1.6);
  assert.equal(analysis.schedule['claude-core'].slackMs, 0);
  assert.equal(analysis.schedule['gpt-api'].slackMs, 250);
  assert.equal(analysis.schedule['gemini-research'].slackMs, 150);

  // Cycle detection must throw 400 with exact cycle witness
  assert.throws(
    () =>
      analyzeDag([
        { id: 'A', deps: ['C'] },
        { id: 'B', deps: ['A'] },
        { id: 'C', deps: ['B'] },
      ]),
    (err) => err.statusCode === 400 && Array.isArray(err.cycle) && err.cycle.length >= 3
  );

  // Bounded-concurrency execution & upstream failure propagation
  const exec = await executeDag(
    [
      { id: 'root', deps: [] },
      { id: 'fail-branch', deps: ['root'] },
      { id: 'ok-branch', deps: ['root'] },
      { id: 'blocked-downstream', deps: ['fail-branch'] },
    ],
    async (node) => {
      if (node.id === 'fail-branch') throw new Error('boom');
      return `ok:${node.id}`;
    },
    { maxConcurrency: 2 }
  );

  assert.equal(exec.results.root.status, 'completed');
  assert.equal(exec.results['ok-branch'].status, 'completed');
  assert.equal(exec.results['fail-branch'].status, 'failed');
  assert.equal(exec.results['blocked-downstream'].status, 'skipped');
});

test('UCB1 Bandit Router: classifies tasks, explores/exploits arms, and hydrates state', () => {
  assert.equal(classifyPromptTask('Refactor the SQL query and fix git patch').taskClass, 'code');
  assert.equal(classifyPromptTask('Check 429 rate limit latency telemetry').taskClass, 'telemetry');

  const router = new BanditRouter();
  const initial = router.scoreCandidates({
    prompt: 'Refactor backend TypeScript module',
    candidates: ['asmoss', 'claude', 'gpt'],
    policy: 'performance',
  });
  assert.equal(initial.taskClass, 'code');
  assert.equal(initial.selected.armId, 'claude');

  // Record strong outcomes for asmoss on synthesis
  for (let i = 0; i < 6; i += 1) {
    router.recordOutcome({
      prompt: 'Summarize these notes',
      armId: 'asmoss',
      success: true,
      latencyMs: 120,
      quality: 0.94,
    });
  }
  const snap = router.getSnapshot();
  assert.equal(snap.totalObservations, 6);

  const restored = new BanditRouter(snap);
  assert.equal(restored.getSnapshot().totalObservations, 6);
  assert.ok(estimateResponseConfidence({ output: 'Clean architectural summary with 3 verified steps.', prompt: 'Summarize' }) > 0.7);
  assert.ok(estimateResponseConfidence({ output: 'Error: unable to complete', prompt: 'Summarize' }) < 0.4);
});

test('Resilience: TokenBucket refill, CircuitBreaker 3-state FSM, and Full-Jitter Backoff', () => {
  let fakeNow = 1000;
  const nowFn = () => fakeNow;

  // TokenBucket burst & monotonic refill
  const bucket = new TokenBucket({ capacity: 2, refillPerSec: 1, nowFn });
  assert.equal(bucket.tryConsume(1).allowed, true);
  assert.equal(bucket.tryConsume(1).allowed, true);
  const denied = bucket.tryConsume(1);
  assert.equal(denied.allowed, false);
  assert.ok(denied.retryAfterMs >= 900);
  fakeNow += 1200;
  assert.equal(bucket.tryConsume(1).allowed, true);

  // CircuitBreaker CLOSED -> OPEN -> HALF_OPEN -> CLOSED
  const cb = new CircuitBreaker({ id: 'gpt', failureThreshold: 2, openDurationMs: 5000, nowFn });
  assert.equal(cb.allowRequest().state, BREAKER_STATES.CLOSED);
  cb.recordFailure();
  assert.equal(cb.state, BREAKER_STATES.CLOSED);
  cb.recordFailure();
  assert.equal(cb.state, BREAKER_STATES.OPEN);
  assert.equal(cb.allowRequest().allowed, false);

  fakeNow += 5000;
  const probe = cb.allowRequest();
  assert.equal(probe.allowed, true);
  assert.equal(probe.state, BREAKER_STATES.HALF_OPEN);
  // Second concurrent probe blocked while first in flight
  assert.equal(cb.allowRequest().allowed, false);
  cb.recordSuccess();
  assert.equal(cb.state, BREAKER_STATES.CLOSED);

  // Full-Jitter Backoff bounds
  const minJ = computeFullJitterBackoffMs(3, { baseMs: 200, capMs: 1000, randFn: () => 0 });
  const maxJ = computeFullJitterBackoffMs(3, { baseMs: 200, capMs: 1000, randFn: () => 1 });
  assert.equal(minJ, 1);
  assert.equal(maxJ, 1000);

  const mgr = new ResilienceManager({ nowFn });
  assert.equal(mgr.preflight('claude').allowed, true);
});

test('Context Engineering: SHA-256 LRU Cache eviction/TTL and Priority-Density Knapsack Packer', () => {
  let fakeNow = 10000;
  const cache = new ContentAddressableCache({ maxEntries: 2, ttlMs: 5000, nowFn: () => fakeNow });

  const k1 = ContentAddressableCache.computeKey({ botId: 'claude', model: 'm1', prompt: 'hello' });
  const k2 = ContentAddressableCache.computeKey({ botId: 'claude', model: 'm1', prompt: 'world' });
  const k3 = ContentAddressableCache.computeKey({ botId: 'claude', model: 'm1', prompt: 'third' });

  cache.set(k1, { output: 'r1' }, 50);
  cache.set(k2, { output: 'r2' }, 60);
  // Access k1 so k2 becomes LRU
  assert.equal(cache.get(k1).output, 'r1');
  cache.set(k3, { output: 'r3' }, 70);
  assert.equal(cache.get(k2), null);
  assert.equal(cache.get(k3).output, 'r3');

  // TTL expiration
  fakeNow += 6000;
  assert.equal(cache.get(k1), null);
  assert.equal(cache.getStats().evictions, 1);

  // Knapsack Context Packer: pins mandatory items, packs highest density
  const packed = packContextBudget({
    maxTokens: 25,
    items: [
      { id: 'sys', content: 'System rule', tokens: 10, pinned: true },
      { id: 'bloat', content: 'Long noisy text', tokens: 20, priority: 1, relevance: 0.2 },
      { id: 'dense', content: 'Exact fix', tokens: 10, priority: 3, relevance: 0.9 },
      { id: 'extra', content: 'Small clue', tokens: 5, priority: 2, relevance: 0.8 },
    ],
  });
  assert.equal(packed.usedTokens, 25);
  assert.deepEqual(
    packed.selected.map((s) => s.id),
    ['sys', 'dense', 'extra']
  );
  assert.equal(packed.dropped[0].id, 'bloat');
});

test('ExecutionLedger: SHA-256 hash chain detects single-field tampering', () => {
  const ledger = new ExecutionLedger({ maxEntries: 50 });
  ledger.append('boot', { host: 'shadow' });
  ledger.append('route', { target: 'claude', tokens: 120 });
  ledger.append('complete', { ok: true });

  const validCheck = ledger.verifyIntegrity();
  assert.equal(validCheck.valid, true);
  assert.equal(validCheck.length, 3);

  // Tamper with payload in entry #1
  ledger.entries[1].payload.tokens = 999999;
  const tamperedCheck = ledger.verifyIntegrity();
  assert.equal(tamperedCheck.valid, false);
  assert.equal(tamperedCheck.brokenAt, 1);
  assert.equal(tamperedCheck.reason, 'sha256_digest_mismatch');
});

test('Engine HTTP API: /api/engine/telemetry, /dag/analyze, /context/pack, and /ledger/verify work in-process', async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-engine-api-'));
  const { server } = await createOrchestratorServer({
    dataDir: path.join(tmpRoot, 'data'),
    reposDir: path.join(tmpRoot, 'repos'),
    appsDir: path.join(tmpRoot, 'apps'),
    enableOpenJarvisDaemon: false,
  });
  t.after(() => {
    server.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  const dagRes = await invokeServer(server, 'POST', '/api/engine/dag/analyze', {
    nodes: [
      { id: 'plan', durationMs: 50, deps: [] },
      { id: 'build', durationMs: 200, deps: ['plan'] },
      { id: 'docs', durationMs: 80, deps: ['plan'] },
    ],
  });
  assert.equal(dagRes.status, 200);
  assert.equal(dagRes.json.analysis.criticalDurationMs, 250);
  assert.deepEqual(dagRes.json.analysis.criticalPath, ['plan', 'build']);

  const cycRes = await invokeServer(server, 'POST', '/api/engine/dag/analyze', {
    nodes: [
      { id: 'x', deps: ['y'] },
      { id: 'y', deps: ['x'] },
    ],
  });
  assert.equal(cycRes.status, 400);

  const packRes = await invokeServer(server, 'POST', '/api/engine/context/pack', {
    maxTokens: 20,
    items: [
      { id: 'pin', tokens: 8, pinned: true, content: 'policy' },
      { id: 'hi', tokens: 10, priority: 4, relevance: 1, content: 'key context' },
      { id: 'lo', tokens: 10, priority: 1, relevance: 0.1, content: 'noise' },
    ],
  });
  assert.equal(packRes.status, 200);
  assert.equal(packRes.json.packed.usedTokens, 18);

  const telRes = await invokeServer(server, 'GET', '/api/engine/telemetry');
  assert.equal(telRes.status, 200);
  assert.equal(telRes.json.ledger.valid, true);

  const verRes = await invokeServer(server, 'GET', '/api/engine/ledger/verify');
  assert.equal(verRes.status, 200);
  assert.equal(verRes.json.valid, true);
});
