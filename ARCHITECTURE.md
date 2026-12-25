# SHADOW OS — Systems & AI Architecture

> **SHADOW OS** is a zero-dependency Node.js multi-agent LLM operating system implementing classic Computer Science scheduling, distributed-systems resilience, statistical decision theory, context-budget memory engineering, and cryptographic auditability—unified behind a real-time Server-Sent Events (SSE) HUD.

---

## 1. Intellectual Lineage (AI & Systems Foundations)

| Subsystem | Research / Engineering Inspiration | Implementation in SHADOW OS |
| --- | --- | --- |
| **LLM OS Memory & Control Plane** | Andrej Karpathy (*Intro to Large Language Models / LLM OS*) — treating the LLM as kernel, context window as RAM, and tools/vaults/disk as I/O | [`src/engine/context.js`](src/engine/context.js), [`src/obsidian.js`](src/obsidian.js), [`src/store.js`](src/store.js) |
| **Cost-Utility Cascading & Bandit Routing** | Berkeley / Stanford *FrugalGPT* & *RouteLLM*; Auer et al. (*Finite-time Analysis of the Multiarmed Bandit Problem*, UCB1) | [`src/engine/router.js`](src/engine/router.js), [`src/capabilities.js`](src/capabilities.js) |
| **Local-First Intelligence Per Watt** | Stanford *OpenJarvis* (*arXiv:2605.17172*) — local-first inference before cloud escalation | [`src/openjarvis.js`](src/openjarvis.js), [`src/capabilities.js`](src/capabilities.js) |
| **DAG Scheduling & Critical Path** | Kahn's Topological Sort ($O(V + E)$), 3-Color DFS Cycle Witness, Critical Path Method (CPM) | [`src/engine/dag.js`](src/engine/dag.js) |
| **Distributed Resilience** | Michael Nygard (*Release It!* Circuit Breaker FSM), Token-Bucket Traffic Shaping, Marc Brooker (*Exponential Backoff & Full Jitter*) | [`src/engine/resilience.js`](src/engine/resilience.js) |
| **Tamper-Evident Auditability** | Append-only SHA-256 Hash-Chained Execution Ledger ($O(N)$ verification) | [`src/engine/ledger.js`](src/engine/ledger.js) |

---

## 2. Core CS Subsystems (`src/engine/`)

### 2.1 DAG Task Scheduler & Critical Path Method ([`src/engine/dag.js`](src/engine/dag.js))
Multi-agent runs are modeled as a **Directed Acyclic Graph** $G = (V, E)$ where vertices are agent subtasks with estimated/observed durations $d(v)$ and edges encode data dependencies:
1. **Cycle Detection & Topological Sort:** Kahn's algorithm partitions $V$ into **parallel execution waves** (anti-chains) in $O(V + E)$ time. If $|T| < |V|$, a 3-color DFS reconstructs the exact cycle witness $[v_i, \dots, v_i]$ and rejects the graph with HTTP `400`.
2. **Critical Path Method (CPM):**
   - **Forward pass:** $\text{ES}(v) = \max_{(u,v)\in E} \text{EF}(u)$, $\text{EF}(v) = \text{ES}(v) + d(v)$.
   - **Backward pass:** $\text{LF}(u) = \min_{(u,v)\in E} \text{LS}(v)$, $\text{LS}(u) = \text{LF}(u) - d(u)$.
   - **Slack:** $\text{slack}(v) = \text{LS}(v) - \text{ES}(v)$. Nodes with $\text{slack}(v) = 0$ form the critical path, yielding theoretical speedup $S = \frac{\sum_v d(v)}{\max_v \text{EF}(v)}$.
3. **Bounded-Concurrency Execution (`executeDag`):** Executes each topological wave using a bounded worker pool, propagates upstream outputs into downstream prompts, and marks descendants `skipped` on upstream failure.

### 2.2 Contextual UCB1 Multi-Armed Bandit Router ([`src/engine/router.js`](src/engine/router.js))
For each prompt task class $c \in \{\text{code}, \text{telemetry}, \text{research}, \text{synthesis}, \text{general}\}$ and candidate arm $m$:

$$U(m \mid c) = \hat{q}_{m,c} + \alpha \sqrt{\frac{\ln N_c}{n_{m,c} + 1}} + \text{fit}(c, m) - \lambda_{\text{cost}}\,\text{Cost}(m) - \lambda_{\text{lat}}\,\text{EMA\_Lat}(m)$$

- **Empirical Learning:** Updates $\hat{q}_{m,c}$ with incremental sample mean (decaying to $\eta = 0.12$ after 10 pulls for non-stationary adaptation) and tracks latency via Exponential Moving Average ($\text{EMA}$).
- **Confidence Calibration:** Evaluates heuristic response confidence (`estimateResponseConfidence`) to support FrugalGPT-style escalation when local models return uncertain or fallback output.

### 2.3 Distributed Resilience ([`src/engine/resilience.js`](src/engine/resilience.js))
- **Token-Bucket Rate Shaper:** $O(1)$ monotonic refill ($\text{tokens} = \min(C, \text{tokens} + \Delta t \cdot r)$) prevents burst overload before hitting upstream HTTP `429` limits.
- **3-State Circuit Breaker FSM:** Transitions cleanly across `CLOSED` $\to$ `OPEN` (after `failureThreshold` or HTTP `429`) $\to$ `HALF_OPEN` (after cooldown, admitting a single probe lock) $\to$ `CLOSED` (on probe success) or back to `OPEN`.
- **Full-Jitter Exponential Backoff:** $\text{sleep} \sim \mathcal{U}(0, \min(\text{cap}, \text{base} \cdot 2^{\text{attempt}}))$ prevents synchronized retry storms.

### 2.4 Content-Addressable Prompt Cache & Context Knapsack ([`src/engine/context.js`](src/engine/context.js))
- **SHA-256 Content-Addressable LRU Cache:** Keys normalized `(botId, model, systemPrompt, prompt, temperature, maxTokens)` tuples with SHA-256, backed by JS `Map` insertion-order $O(1)$ LRU eviction and TTL expiration.
- **Priority-Density Context Packer:** Allocates finite token budgets (`maxContextTokens`) by placing mandatory `pinned` rules first and greedily packing optional memory/vault/repo chunks in descending $\frac{\text{priority} \times \text{relevance}}{\text{tokens}}$ density order.

### 2.5 Cryptographic Hash-Chained Execution Ledger ([`src/engine/ledger.js`](src/engine/ledger.js))
Every routing decision, rate-limit trip, recovery, and DAG run is appended to a tamper-evident ledger:

$$H_i = \text{SHA-256}(i \,\|\, H_{i-1} \,\|\, \text{ts}_i \,\|\, \text{type}_i \,\|\, \text{CanonicalJSON}(\text{payload}_i))$$

`GET /api/engine/ledger/verify` performs an $O(N)$ verification pass that detects any single-bit mutation, reordering, or truncation.

---

## 3. Atomic Persistence & Secret Isolation ([`src/store.js`](src/store.js))
- **Crash-Safe Atomic Writes:** Every state checkpoint writes to `<file>.<pid>.<ts>.<rand>.tmp` and commits via `fs.renameSync` (POSIX atomic rename) so mid-run `429` pauses or restarts never corrupt JSON state.
- **Zero-Leak Secret Boundary:** API keys are stored strictly server-side in `StateStore.secrets` and projected over REST/SSE solely as `{ hasApiKey, maskedKey }`.
