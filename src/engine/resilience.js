/**
 * Distributed Systems Resilience Primitives:
 * 1. Token-Bucket Rate Limiter (O(1) monotonic refill)
 * 2. 3-State Circuit Breaker Finite State Machine (CLOSED -> OPEN -> HALF_OPEN)
 * 3. Full-Jitter Exponential Backoff (prevents retry thundering herds)
 */

export const BREAKER_STATES = Object.freeze({
  CLOSED: 'CLOSED',
  OPEN: 'OPEN',
  HALF_OPEN: 'HALF_OPEN',
});

/**
 * Full-Jitter Exponential Backoff:
 *   sleep = Uniform(0, min(capMs, baseMs * 2^attempt))
 * Reference: Marc Brooker (AWS Architecture Blog, "Exponential Backoff And Jitter").
 */
export function computeFullJitterBackoffMs(
  attempt = 0,
  { baseMs = 250, capMs = 15000, randFn = Math.random } = {}
) {
  const exp = Math.min(capMs, baseMs * Math.pow(2, Math.max(0, Math.floor(attempt))));
  return Math.max(1, Math.round(randFn() * exp));
}

export class TokenBucket {
  constructor({ capacity = 30, refillPerSec = 2, nowFn = () => Date.now() } = {}) {
    this.capacity = Math.max(1, Number(capacity) || 30);
    this.refillPerSec = Math.max(0.05, Number(refillPerSec) || 2);
    this.nowFn = nowFn;
    this.tokens = this.capacity;
    this.lastRefillMs = this.nowFn();
  }

  refill() {
    const now = this.nowFn();
    const elapsedSec = Math.max(0, (now - this.lastRefillMs) / 1000);
    if (elapsedSec > 0) {
      this.tokens = Math.min(this.capacity, this.tokens + elapsedSec * this.refillPerSec);
      this.lastRefillMs = now;
    }
  }

  tryConsume(cost = 1) {
    this.refill();
    const need = Math.max(0.1, Number(cost) || 1);
    if (this.tokens >= need) {
      this.tokens -= need;
      return { allowed: true, remaining: Number(this.tokens.toFixed(2)), retryAfterMs: 0 };
    }
    const deficit = need - this.tokens;
    const retryAfterMs = Math.ceil((deficit / this.refillPerSec) * 1000);
    return { allowed: false, remaining: Number(this.tokens.toFixed(2)), retryAfterMs };
  }

  getState() {
    this.refill();
    return {
      capacity: this.capacity,
      tokens: Number(this.tokens.toFixed(2)),
      refillPerSec: this.refillPerSec,
    };
  }
}

export class CircuitBreaker {
  constructor({
    id,
    failureThreshold = 3,
    openDurationMs = 15000,
    halfOpenMaxProbes = 1,
    nowFn = () => Date.now(),
  } = {}) {
    this.id = id || 'default';
    this.failureThreshold = Math.max(1, Number(failureThreshold) || 3);
    this.openDurationMs = Math.max(200, Number(openDurationMs) || 15000);
    this.halfOpenMaxProbes = Math.max(1, Number(halfOpenMaxProbes) || 1);
    this.nowFn = nowFn;

    this.state = BREAKER_STATES.CLOSED;
    this.consecutiveFailures = 0;
    this.totalTrips = 0;
    this.openedAtMs = null;
    this.openUntilMs = null;
    this.halfOpenInFlight = 0;
  }

  refreshState() {
    if (this.state === BREAKER_STATES.OPEN && this.openUntilMs !== null && this.nowFn() >= this.openUntilMs) {
      this.state = BREAKER_STATES.HALF_OPEN;
      this.halfOpenInFlight = 0;
    }
    return this.state;
  }

  allowRequest() {
    const st = this.refreshState();
    if (st === BREAKER_STATES.CLOSED) {
      return { allowed: true, state: st, retryAfterMs: 0 };
    }
    if (st === BREAKER_STATES.OPEN) {
      const retryAfterMs = Math.max(100, (this.openUntilMs || this.nowFn()) - this.nowFn());
      return { allowed: false, state: st, retryAfterMs };
    }
    // HALF_OPEN: admit bounded probe requests
    if (this.halfOpenInFlight < this.halfOpenMaxProbes) {
      this.halfOpenInFlight += 1;
      return { allowed: true, state: st, retryAfterMs: 0, isProbe: true };
    }
    return { allowed: false, state: st, retryAfterMs: 500 };
  }

  recordSuccess() {
    this.consecutiveFailures = 0;
    this.halfOpenInFlight = 0;
    this.openedAtMs = null;
    this.openUntilMs = null;
    this.state = BREAKER_STATES.CLOSED;
  }

  recordFailure({ forceOpen = false, cooldownMs = null } = {}) {
    const now = this.nowFn();
    if (this.state === BREAKER_STATES.HALF_OPEN) {
      this.tripOpen(cooldownMs || this.openDurationMs, now);
      return;
    }
    this.consecutiveFailures += 1;
    if (forceOpen || this.consecutiveFailures >= this.failureThreshold) {
      this.tripOpen(cooldownMs || this.openDurationMs, now);
    }
  }

  tripOpen(durationMs, now = this.nowFn()) {
    this.state = BREAKER_STATES.OPEN;
    this.openedAtMs = now;
    this.openUntilMs = now + Math.max(200, Number(durationMs) || this.openDurationMs);
    this.halfOpenInFlight = 0;
    this.totalTrips += 1;
  }

  reset() {
    this.recordSuccess();
  }

  getState() {
    this.refreshState();
    return {
      id: this.id,
      state: this.state,
      consecutiveFailures: this.consecutiveFailures,
      failureThreshold: this.failureThreshold,
      totalTrips: this.totalTrips,
      openUntil: this.openUntilMs ? new Date(this.openUntilMs).toISOString() : null,
    };
  }
}

export class ResilienceManager {
  constructor({ nowFn = () => Date.now() } = {}) {
    this.nowFn = nowFn;
    this.breakers = new Map();
    this.buckets = new Map();
  }

  ensureBot(botId) {
    if (!this.breakers.has(botId)) {
      this.breakers.set(botId, new CircuitBreaker({ id: botId, nowFn: this.nowFn }));
    }
    if (!this.buckets.has(botId)) {
      this.buckets.set(botId, new TokenBucket({ capacity: 30, refillPerSec: 3, nowFn: this.nowFn }));
    }
    return {
      breaker: this.breakers.get(botId),
      bucket: this.buckets.get(botId),
    };
  }

  preflight(botId) {
    const { breaker, bucket } = this.ensureBot(botId);
    const cb = breaker.allowRequest();
    if (!cb.allowed) {
      return { allowed: false, reason: 'circuit_open', ...cb };
    }
    const tb = bucket.tryConsume(1);
    if (!tb.allowed) {
      if (cb.isProbe) breaker.halfOpenInFlight = Math.max(0, breaker.halfOpenInFlight - 1);
      return { allowed: false, reason: 'token_bucket_exhausted', state: breaker.state, ...tb };
    }
    return { allowed: true, state: breaker.state, remainingTokens: tb.remaining };
  }

  recordSuccess(botId) {
    const { breaker } = this.ensureBot(botId);
    breaker.recordSuccess();
  }

  recordFailure(botId, opts = {}) {
    const { breaker } = this.ensureBot(botId);
    breaker.recordFailure(opts);
  }

  reset(botId) {
    const { breaker } = this.ensureBot(botId);
    breaker.reset();
  }

  getTelemetry() {
    const out = {};
    for (const botId of this.breakers.keys()) {
      out[botId] = {
        circuitBreaker: this.breakers.get(botId).getState(),
        tokenBucket: this.buckets.get(botId).getState(),
      };
    }
    return out;
  }
}
