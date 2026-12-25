# SHADOW OS

> **A zero-dependency Node.js multi-agent LLM Operating System** uniting **Claude**, **Muse**, **GPT**, **Grok**, **Gemini**, **ASMOSS**, and **OpenJarvis** behind a real-time SSE HUD—engineered with formal Computer Science scheduling, statistical bandit routing, distributed-systems resilience, context-budget packing, and cryptographic auditability.

See [ARCHITECTURE.md](ARCHITECTURE.md) for the mathematical formulations, complexity bounds, and AI systems lineage behind each subsystem.

---

## Core CS & AI Systems Engineering (`src/engine/`)

| Subsystem | Module | Key Concepts Implemented |
| --- | --- | --- |
| **DAG & Critical Path Scheduler** | [`src/engine/dag.js`](src/engine/dag.js) | $O(V+E)$ Kahn's topological waves, 3-color DFS cycle witness, Critical Path Method (CPM) forward/backward slack DP, bounded-concurrency wave executor |
| **Contextual UCB1 Bandit Router** | [`src/engine/router.js`](src/engine/router.js) | Auer et al. UCB1 exploration-exploitation + FrugalGPT cost/latency regularization, EMA latency tracking, confidence calibration |
| **Distributed Resilience** | [`src/engine/resilience.js`](src/engine/resilience.js) | $O(1)$ Token-Bucket rate shaper, 3-state Circuit Breaker FSM (`CLOSED`/`OPEN`/`HALF_OPEN`), Marc Brooker Full-Jitter Exponential Backoff |
| **Context Engineering & Cache** | [`src/engine/context.js`](src/engine/context.js) | SHA-256 content-addressable $O(1)$ LRU prompt cache with TTL, priority-density Context-Budget Knapsack packer |
| **Tamper-Evident Audit Log** | [`src/engine/ledger.js`](src/engine/ledger.js) | Append-only SHA-256 hash-chained execution ledger with $O(N)$ integrity verification |

---

## Multi-Bot Control Plane & Capabilities

- **5 Frontier & Local Bots (`Claude`, `Muse`, `GPT`, `Grok`, `Gemini`)**: Unified adapters for Anthropic Messages API / `claude` CLI, Muse / Ollama HTTP endpoints, OpenAI Chat Completions / `codex` CLI, xAI Grok API, and Google Gemini `generateContent` REST API / `gemini` CLI.
- **J-Router + ASMOSS Local-First Cascade**: Policy-driven routing (`cost-saver`, `balanced`, `performance`, `local-only`, `claude-first`) with live token/USD savings tracking and optional Stanford [OpenJarvis](https://arxiv.org/abs/2605.17172) integration.
- **Atomic Checkpoint Recovery & HTTP 429 Cooldowns**: POSIX temp-file + `renameSync` state persistence (`data/orchestrator-state.json`, `data/runs/<id>.json`) that auto-resumes rate-limited runs across server restarts.
- **Obsidian Vault & Multi-Repo GitHub Workspace**: Path-traversal-guarded Obsidian markdown scanner/reader/writer ([`src/obsidian.js`](src/obsidian.js)) and multi-repo Git workspace manager ([`src/repos.js`](src/repos.js)).
- **Zero-Leak Secret Isolation**: Raw API keys remain strictly server-side and are projected only as masked tokens (`hasApiKey`, `maskedKey`) across `/api/state` and SSE `/api/events`.

---

## Quick Start

**Requirements:** Node.js `>= 20` and `git` (zero external `npm` runtime dependencies).

```bash
npm start
# -> SHADOW OS listening on http://127.0.0.1:3000
```

Open **`http://127.0.0.1:3000`** in your browser. Click **`Config`** on any bot card to save its API key/endpoint and execution mode, or pass optional environment variables (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `XAI_API_KEY`, `GEMINI_API_KEY`, `OLLAMA_HOST`, `MUSE_ENDPOINT`, `PORT`, `HOST`).

---

## API Overview

### CS Core Engine Endpoints
- `GET /api/engine/telemetry` — Live UCB1 bandit arms, Circuit Breakers & Token Buckets, SHA-256 LRU cache stats, DAG metrics, and Ledger status
- `POST /api/engine/dag/analyze` — Compute Kahn topological waves, Critical Path, per-node slack, and speedup (or exact cycle witness on cyclic graphs)
- `POST /api/engine/dag/execute` — Execute a custom multi-bot task DAG concurrently across topological waves
- `POST /api/engine/context/pack` — Pack weighted context chunks under a strict `maxTokens` budget
- `GET /api/engine/ledger/verify` — Verify the entire SHA-256 execution hash chain

### Control Plane Endpoints
- `GET /api/health` & `GET /api/state` & `GET /api/events` (SSE stream)
- `POST /api/bots/:id/prompt`, `POST /api/bots/broadcast`, `PATCH /api/bots/:id/config`, `POST /api/bots/:id/action`
- `POST /api/router/dispatch`, `GET /api/capabilities`, `PATCH /api/capabilities`
- `POST /api/runs`, `POST /api/runs/:id/{pause,resume,simulate-limit,launch}`, `/preview/:runId/*`
- `GET /api/obsidian/{notes,note}`, `POST /api/obsidian/save`, `/api/repos/*`

---

## Verification

```bash
# Syntax check across all server, CS engine, and frontend modules
npm run check

# Run CS engine unit tests, capabilities, and headless browser HUD verification
node --test test/engine.test.js test/capabilities.test.js test/hud-browser.test.js

# Run full test suite (includes live 127.0.0.1 socket integration tests)
npm test
```
