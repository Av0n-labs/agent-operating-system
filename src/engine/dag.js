/**
 * Directed Acyclic Graph (DAG) Task Scheduler & Critical Path Method (CPM) Analyzer.
 *
 * Implements:
 * - O(V + E) Kahn's topological sort with deterministic tie-breaking
 * - 3-color DFS cycle detection returning the exact cycle witness path
 * - Longest-path Dynamic Programming for Critical Path Method (CPM):
 *   earliestStart, earliestFinish, latestStart, latestFinish, slack, and critical path
 * - Anti-chain (topological wave) partitioning for bounded-concurrency execution
 */

/**
 * Normalize and validate DAG node descriptors.
 * Each node: { id, title?, botId?, durationMs?, deps?: string[] }
 */
export function normalizeDagNodes(rawNodes = []) {
  if (!Array.isArray(rawNodes)) {
    throw Object.assign(new Error('DAG nodes must be an array.'), { statusCode: 400 });
  }

  const byId = new Map();
  const ordered = [];

  for (const raw of rawNodes) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw Object.assign(new Error('Each DAG node must be an object.'), { statusCode: 400 });
    }
    const id = typeof raw.id === 'string' ? raw.id.trim() : '';
    if (!id) {
      throw Object.assign(new Error('Each DAG node requires a non-empty string id.'), { statusCode: 400 });
    }
    if (byId.has(id)) {
      throw Object.assign(new Error(`Duplicate DAG node id "${id}".`), { statusCode: 400 });
    }

    const durationRaw = raw.durationMs ?? raw.estimatedMs ?? 100;
    const durationMs = Number.isFinite(Number(durationRaw)) && Number(durationRaw) >= 0
      ? Math.round(Number(durationRaw))
      : 100;

    const depsRaw = Array.isArray(raw.deps)
      ? raw.deps
      : Array.isArray(raw.dependencies)
        ? raw.dependencies
        : [];
    const deps = [];
    const seenDeps = new Set();
    for (const d of depsRaw) {
      if (typeof d !== 'string' || !d.trim()) continue;
      const cleanDep = d.trim();
      if (cleanDep === id) {
        throw Object.assign(new Error(`Self-dependency cycle detected on node "${id}".`), {
          statusCode: 400,
          cycle: [id, id],
        });
      }
      if (!seenDeps.has(cleanDep)) {
        seenDeps.add(cleanDep);
        deps.push(cleanDep);
      }
    }

    const node = {
      ...raw,
      id,
      durationMs,
      deps,
    };
    byId.set(id, node);
    ordered.push(node);
  }

  for (const node of ordered) {
    for (const dep of node.deps) {
      if (!byId.has(dep)) {
        throw Object.assign(
          new Error(`DAG node "${node.id}" depends on unknown node "${dep}".`),
          { statusCode: 400 }
        );
      }
    }
  }

  return { ordered, byId };
}

/**
 * Find a concrete cycle witness path via 3-color DFS (0=unvisited, 1=visiting, 2=done).
 */
export function findCyclePath(orderedNodes, byId) {
  const color = new Map();
  const parent = new Map();
  const adj = new Map(orderedNodes.map((n) => [n.id, []]));
  for (const n of orderedNodes) {
    for (const dep of n.deps) {
      adj.get(dep).push(n.id);
    }
  }

  for (const start of orderedNodes) {
    if ((color.get(start.id) || 0) !== 0) continue;

    const stack = [{ id: start.id, nextIdx: 0 }];
    color.set(start.id, 1);

    while (stack.length > 0) {
      const top = stack[stack.length - 1];
      const neighbors = adj.get(top.id) || [];
      if (top.nextIdx >= neighbors.length) {
        color.set(top.id, 2);
        stack.pop();
        continue;
      }

      const nextId = neighbors[top.nextIdx];
      top.nextIdx += 1;
      const nextColor = color.get(nextId) || 0;
      if (nextColor === 1) {
        // Reconstruct cycle [nextId, ..., top.id, nextId]
        const cycle = [nextId];
        for (let i = stack.length - 1; i >= 0; i -= 1) {
          cycle.push(stack[i].id);
          if (stack[i].id === nextId) break;
        }
        cycle.reverse();
        return cycle;
      }
      if (nextColor === 0) {
        parent.set(nextId, top.id);
        color.set(nextId, 1);
        stack.push({ id: nextId, nextIdx: 0 });
      }
    }
  }
  return null;
}

/**
 * Analyze a DAG using Kahn's topological sort, parallel wave decomposition,
 * and Critical Path Method (CPM) dynamic programming.
 */
export function analyzeDag(rawNodes = []) {
  const { ordered, byId } = normalizeDagNodes(rawNodes);
  if (ordered.length === 0) {
    return {
      valid: true,
      nodeCount: 0,
      edgeCount: 0,
      topologicalOrder: [],
      waves: [],
      criticalPath: [],
      criticalDurationMs: 0,
      serialDurationMs: 0,
      theoreticalSpeedup: 1,
      schedule: {},
    };
  }

  const adj = new Map(ordered.map((n) => [n.id, []]));
  const inDegree = new Map(ordered.map((n) => [n.id, n.deps.length]));
  const indexOrder = new Map(ordered.map((n, i) => [n.id, i]));
  let edgeCount = 0;

  for (const node of ordered) {
    for (const dep of node.deps) {
      adj.get(dep).push(node.id);
      edgeCount += 1;
    }
  }

  // Kahn's topological level-by-level wave decomposition
  let frontier = ordered
    .filter((n) => inDegree.get(n.id) === 0)
    .map((n) => n.id);
  const topologicalOrder = [];
  const waves = [];

  while (frontier.length > 0) {
    frontier.sort((a, b) => indexOrder.get(a) - indexOrder.get(b));
    waves.push([...frontier]);
    const nextFrontier = [];

    for (const u of frontier) {
      topologicalOrder.push(u);
      for (const v of adj.get(u)) {
        const deg = inDegree.get(v) - 1;
        inDegree.set(v, deg);
        if (deg === 0) {
          nextFrontier.push(v);
        }
      }
    }
    frontier = nextFrontier;
  }

  if (topologicalOrder.length !== ordered.length) {
    const cycle = findCyclePath(ordered, byId) || [];
    throw Object.assign(
      new Error(`Cycle detected in task DAG: ${cycle.join(' -> ') || 'unknown cycle'}`),
      { statusCode: 400, cycle }
    );
  }

  // Forward pass (Longest-path DP for Earliest Start / Earliest Finish)
  const earliestStart = new Map();
  const earliestFinish = new Map();
  const predecessor = new Map();

  for (const id of topologicalOrder) {
    const node = byId.get(id);
    let es = 0;
    let bestPred = null;
    for (const dep of node.deps) {
      const depFinish = earliestFinish.get(dep) || 0;
      if (depFinish >= es) {
        es = depFinish;
        bestPred = dep;
      }
    }
    earliestStart.set(id, es);
    earliestFinish.set(id, es + node.durationMs);
    if (bestPred !== null) predecessor.set(id, bestPred);
  }

  let criticalDurationMs = 0;
  let criticalSink = topologicalOrder[0];
  for (const id of topologicalOrder) {
    const ef = earliestFinish.get(id) || 0;
    if (ef >= criticalDurationMs) {
      criticalDurationMs = ef;
      criticalSink = id;
    }
  }

  // Backward pass (Latest Start / Latest Finish / Slack)
  const latestStart = new Map();
  const latestFinish = new Map();
  for (let i = topologicalOrder.length - 1; i >= 0; i -= 1) {
    const id = topologicalOrder[i];
    const node = byId.get(id);
    const children = adj.get(id) || [];
    let lf = criticalDurationMs;
    if (children.length > 0) {
      lf = Math.min(...children.map((c) => latestStart.get(c)));
    }
    latestFinish.set(id, lf);
    latestStart.set(id, lf - node.durationMs);
  }

  // Reconstruct critical path from criticalSink backwards
  const criticalPath = [];
  let cursor = criticalSink;
  while (cursor) {
    criticalPath.push(cursor);
    cursor = predecessor.get(cursor) || null;
  }
  criticalPath.reverse();

  const schedule = {};
  let serialDurationMs = 0;
  for (let wIdx = 0; wIdx < waves.length; wIdx += 1) {
    for (const id of waves[wIdx]) {
      const node = byId.get(id);
      serialDurationMs += node.durationMs;
      const es = earliestStart.get(id);
      const ls = latestStart.get(id);
      const slackMs = Math.max(0, ls - es);
      schedule[id] = {
        id,
        wave: wIdx,
        durationMs: node.durationMs,
        earliestStartMs: es,
        earliestFinishMs: earliestFinish.get(id),
        latestStartMs: ls,
        latestFinishMs: latestFinish.get(id),
        slackMs,
        isCritical: slackMs === 0,
      };
    }
  }

  const theoreticalSpeedup =
    criticalDurationMs > 0 ? Number((serialDurationMs / criticalDurationMs).toFixed(2)) : 1;

  return {
    valid: true,
    nodeCount: ordered.length,
    edgeCount,
    topologicalOrder,
    waves,
    criticalPath,
    criticalDurationMs,
    serialDurationMs,
    theoreticalSpeedup,
    schedule,
  };
}

/**
 * Execute a validated DAG in topological waves with bounded worker concurrency.
 * Each wave runs independent nodes concurrently; failure of a dependency skips downstream dependents.
 */
export async function executeDag(rawNodes, executor, { maxConcurrency = 4 } = {}) {
  const analysis = analyzeDag(rawNodes);
  const { byId } = normalizeDagNodes(rawNodes);
  const results = new Map();
  const limit = Math.max(1, Math.min(Number(maxConcurrency) || 4, 16));

  for (const wave of analysis.waves) {
    const queue = [...wave];
    const workers = Array.from({ length: Math.min(limit, queue.length) }, async () => {
      while (queue.length > 0) {
        const nodeId = queue.shift();
        const node = byId.get(nodeId);
        const failedDeps = node.deps.filter((d) => results.get(d)?.status !== 'completed');
        if (failedDeps.length > 0) {
          results.set(nodeId, {
            id: nodeId,
            status: 'skipped',
            reason: `Skipped due to upstream dependency failure: ${failedDeps.join(', ')}`,
          });
          continue;
        }

        const depOutputs = Object.fromEntries(
          node.deps.map((d) => [d, results.get(d)?.output ?? null])
        );
        const started = Date.now();
        try {
          const output = await executor(node, depOutputs, analysis.schedule[nodeId]);
          results.set(nodeId, {
            id: nodeId,
            status: 'completed',
            latencyMs: Math.max(1, Date.now() - started),
            output,
          });
        } catch (err) {
          results.set(nodeId, {
            id: nodeId,
            status: 'failed',
            latencyMs: Math.max(1, Date.now() - started),
            error: err.message,
          });
        }
      }
    });
    await Promise.all(workers);
  }

  return {
    analysis,
    results: Object.fromEntries(analysis.topologicalOrder.map((id) => [id, results.get(id)])),
  };
}
