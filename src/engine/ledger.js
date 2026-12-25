import crypto from 'node:crypto';

/**
 * Tamper-Evident Cryptographic Hash-Chained Execution Ledger.
 *
 * Each entry binds:
 *   entryHash = SHA-256(index | prevHash | ts | eventType | canonicalJson(payload))
 * Any post-hoc modification, deletion, or reordering invalidates verifyIntegrity().
 */

export const GENESIS_HASH = '0'.repeat(64);

function canonicalStringify(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalStringify(v)).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalStringify(value[k])}`).join(',')}}`;
}

export function computeEntryHash({ index, prevHash, ts, eventType, payload }) {
  const preimage = `${index}|${prevHash}|${ts}|${eventType}|${canonicalStringify(payload ?? {})}`;
  return crypto.createHash('sha256').update(preimage, 'utf8').digest('hex');
}

export class ExecutionLedger {
  constructor({ maxEntries = 500, initialEntries = null } = {}) {
    this.maxEntries = Math.max(10, Number(maxEntries) || 500);
    this.entries = [];
    this.anchorHash = GENESIS_HASH;
    if (Array.isArray(initialEntries) && initialEntries.length > 0) {
      this.entries = initialEntries.map((e) => ({ ...e }));
      this.anchorHash = this.entries[0]?.prevHash || GENESIS_HASH;
    }
  }

  append(eventType, payload = {}) {
    const prev = this.entries[this.entries.length - 1] || null;
    const index = prev ? prev.index + 1 : 0;
    const prevHash = prev ? prev.hash : GENESIS_HASH;
    const ts = new Date().toISOString();
    const cleanType = String(eventType || 'event');
    const cleanPayload = payload && typeof payload === 'object' ? payload : { value: payload };
    const hash = computeEntryHash({
      index,
      prevHash,
      ts,
      eventType: cleanType,
      payload: cleanPayload,
    });
    const entry = { index, ts, eventType: cleanType, payload: cleanPayload, prevHash, hash };
    this.entries.push(entry);

    if (this.entries.length > this.maxEntries) {
      this.entries.shift();
      this.anchorHash = this.entries[0]?.prevHash || GENESIS_HASH;
    }
    return entry;
  }

  /**
   * O(N) cryptographic verification of the retained hash chain.
   */
  verifyIntegrity() {
    if (this.entries.length === 0) {
      return { valid: true, length: 0, headHash: GENESIS_HASH, brokenAt: null };
    }

    let expectedPrev = this.entries[0].prevHash;
    let expectedIndex = this.entries[0].index;

    for (let i = 0; i < this.entries.length; i += 1) {
      const e = this.entries[i];
      if (e.index !== expectedIndex || e.prevHash !== expectedPrev) {
        return {
          valid: false,
          length: this.entries.length,
          headHash: this.entries[this.entries.length - 1]?.hash || GENESIS_HASH,
          brokenAt: i,
          reason: 'index_or_prevHash_mismatch',
        };
      }
      const recomputed = computeEntryHash({
        index: e.index,
        prevHash: e.prevHash,
        ts: e.ts,
        eventType: e.eventType,
        payload: e.payload,
      });
      if (recomputed !== e.hash) {
        return {
          valid: false,
          length: this.entries.length,
          headHash: this.entries[this.entries.length - 1]?.hash || GENESIS_HASH,
          brokenAt: i,
          reason: 'sha256_digest_mismatch',
        };
      }
      expectedPrev = e.hash;
      expectedIndex += 1;
    }

    return {
      valid: true,
      length: this.entries.length,
      headHash: this.entries[this.entries.length - 1].hash,
      brokenAt: null,
    };
  }

  getSummary() {
    const check = this.verifyIntegrity();
    return {
      ...check,
      recent: this.entries.slice(-8).reverse(),
    };
  }
}
