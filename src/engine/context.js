import crypto from 'node:crypto';

/**
 * Content-Addressable SHA-256 LRU Prompt Cache & Priority-Density Context Packer.
 *
 * Implements:
 * - Content-addressable SHA-256 keying over normalized request parameters
 * - O(1) Map-order LRU eviction with bounded capacity & TTL expiration
 * - Value-per-token Context Budget Packer (Knapsack heuristic with pinned priority items)
 */

export function estimateTokens(text = '') {
  const str = String(text || '');
  if (!str) return 0;
  return Math.max(1, Math.ceil(str.length / 4));
}

export class ContentAddressableCache {
  constructor({ maxEntries = 256, ttlMs = 5 * 60 * 1000, nowFn = () => Date.now() } = {}) {
    this.maxEntries = Math.max(1, Number(maxEntries) || 256);
    this.ttlMs = Math.max(1000, Number(ttlMs) || 300000);
    this.nowFn = nowFn;
    this.entries = new Map(); // Insertion order reflects LRU -> MRU
    this.hits = 0;
    this.misses = 0;
    this.evictions = 0;
    this.tokensSaved = 0;
  }

  static computeKey({ botId = '', model = '', systemPrompt = '', prompt = '', temperature = 0.3, maxTokens = 2048 } = {}) {
    const canonical = JSON.stringify([
      String(botId),
      String(model),
      String(systemPrompt || '').trim(),
      String(prompt || '').trim(),
      Number(temperature ?? 0.3),
      Number(maxTokens ?? 2048),
    ]);
    return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
  }

  get(key) {
    if (!this.entries.has(key)) {
      this.misses += 1;
      return null;
    }
    const item = this.entries.get(key);
    if (this.nowFn() - item.createdAtMs > this.ttlMs) {
      this.entries.delete(key);
      this.misses += 1;
      return null;
    }
    // Promote to MRU in O(1)
    this.entries.delete(key);
    this.entries.set(key, item);
    this.hits += 1;
    this.tokensSaved += item.tokensDelta || 0;
    return { ...item.value, cacheKey: key };
  }

  set(key, value, tokensDelta = 0) {
    if (this.entries.has(key)) {
      this.entries.delete(key);
    } else if (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) {
        this.entries.delete(oldestKey);
        this.evictions += 1;
      }
    }
    this.entries.set(key, {
      createdAtMs: this.nowFn(),
      tokensDelta: Number(tokensDelta) || 0,
      value: { ...value },
    });
  }

  clear() {
    this.entries.clear();
  }

  getStats() {
    const total = this.hits + this.misses;
    return {
      capacity: this.maxEntries,
      size: this.entries.size,
      ttlMs: this.ttlMs,
      hits: this.hits,
      misses: this.misses,
      evictions: this.evictions,
      hitRate: total > 0 ? Number((this.hits / total).toFixed(4)) : 0,
      tokensSaved: this.tokensSaved,
    };
  }
}

/**
 * Pack context segments under a strict `maxTokens` budget using:
 * 1. Mandatory pinned items first (e.g., system policy / active prompt)
 * 2. Value-density (priority * relevance / tokens) greedy knapsack selection
 */
export function packContextBudget({ items = [], maxTokens = 4096 } = {}) {
  const budget = Math.max(1, Math.round(Number(maxTokens) || 4096));
  if (!Array.isArray(items)) {
    throw Object.assign(new Error('Context items must be an array.'), { statusCode: 400 });
  }

  const normalized = items.map((item, idx) => {
    const content = String(item?.content || '');
    const tokens = Number.isFinite(Number(item?.tokens)) && Number(item.tokens) > 0
      ? Math.round(Number(item.tokens))
      : estimateTokens(content);
    const priority = Number.isFinite(Number(item?.priority)) ? Number(item.priority) : 1;
    const relevance = Number.isFinite(Number(item?.relevance)) ? Math.max(0.01, Number(item.relevance)) : 1;
    const pinned = Boolean(item?.pinned);
    return {
      id: item?.id || `ctx-${idx + 1}`,
      source: item?.source || 'memory',
      content,
      tokens,
      priority,
      relevance,
      pinned,
      density: (priority * relevance) / Math.max(1, tokens),
      order: idx,
    };
  });

  const pinnedItems = normalized.filter((i) => i.pinned);
  const optionalItems = normalized
    .filter((i) => !i.pinned)
    .sort((a, b) => b.density - a.density || b.priority - a.priority || a.order - b.order);

  const selected = [];
  const dropped = [];
  let usedTokens = 0;

  for (const item of pinnedItems) {
    if (usedTokens + item.tokens <= budget) {
      selected.push(item);
      usedTokens += item.tokens;
    } else {
      dropped.push({ id: item.id, tokens: item.tokens, reason: 'exceeds_budget' });
    }
  }

  for (const item of optionalItems) {
    if (usedTokens + item.tokens <= budget) {
      selected.push(item);
      usedTokens += item.tokens;
    } else {
      dropped.push({ id: item.id, tokens: item.tokens, reason: 'budget_full' });
    }
  }

  selected.sort((a, b) => a.order - b.order);

  return {
    budgetTokens: budget,
    usedTokens,
    remainingTokens: Math.max(0, budget - usedTokens),
    utilization: Number((usedTokens / budget).toFixed(4)),
    selectedCount: selected.length,
    droppedCount: dropped.length,
    selected: selected.map(({ order: _o, ...rest }) => rest),
    dropped,
  };
}
