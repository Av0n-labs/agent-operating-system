/**
 * OpenJarvis Studio Drawer & Seamless Integration Module for SHADOW OS
 */

const ojState = {
  tab: 'core', // 'core' | 'agents' | 'memory' | 'traces' | 'connectors' | 'security'
  loading: false,
  status: null,
  models: [],
  recommendedModel: null,
  telemetry: null,
  agentsData: null,
  selectedAgentId: null,
  selectedAgentDetail: null,
  memoryOverview: null,
  memoryResults: null,
  researchResult: null,
  traces: [],
  selectedTrace: null,
  learningData: null,
  cliOutput: null,
  catalog: null,
  digestData: null,
  securityData: null,
  ttsResult: null,
};

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtNum(val, digits = 2) {
  const n = Number(val);
  if (!Number.isFinite(n)) return '0';
  return n.toLocaleString(undefined, { maximumFractionDigits: digits });
}

export function createOpenJarvisStudio({ api, toast, applyServerState, speakText }) {
  function isOpen() {
    const ov = document.getElementById('openjarvisOverlay');
    return Boolean(ov && !ov.classList.contains('hidden'));
  }

  function close() {
    const ov = document.getElementById('openjarvisOverlay');
    if (ov) {
      ov.classList.add('hidden');
      ov.setAttribute('aria-hidden', 'true');
    }
  }

  function updateHeaderBadge(status) {
    const pill = document.getElementById('ojHeaderStatusPill');
    if (!pill) return;
    const online = Boolean(status?.online);
    pill.textContent = online
      ? `ONLINE · ${String(status.model || status.engine || 'READY').toUpperCase()}`
      : status?.starting
        ? 'STARTING...'
        : 'OFFLINE';
    pill.style.color = online ? 'var(--hud-emerald)' : 'var(--hud-amber)';
  }

  async function loadTabData(tab = ojState.tab) {
    ojState.loading = true;
    renderBody();
    try {
      const stRes = await api('/api/openjarvis/status');
      ojState.status = stRes.openjarvis;
      updateHeaderBadge(ojState.status);

      if (tab === 'core') {
        const [modelsRes, telRes] = await Promise.allSettled([
          api('/api/openjarvis/models'),
          api('/api/openjarvis/telemetry'),
        ]);
        if (modelsRes.status === 'fulfilled') {
          ojState.models = modelsRes.value.models || [];
          ojState.recommendedModel = modelsRes.value.recommended || null;
        }
        if (telRes.status === 'fulfilled') {
          ojState.telemetry = telRes.value;
        }
      } else if (tab === 'agents') {
        ojState.agentsData = await api('/api/openjarvis/agents');
        if (ojState.selectedAgentId) {
          try {
            ojState.selectedAgentDetail = await api(`/api/openjarvis/agents/${encodeURIComponent(ojState.selectedAgentId)}`);
          } catch {
            ojState.selectedAgentDetail = null;
          }
        }
      } else if (tab === 'memory') {
        ojState.memoryOverview = await api('/api/openjarvis/memory');
      } else if (tab === 'traces') {
        const [trRes, lrRes] = await Promise.allSettled([
          api('/api/openjarvis/traces?limit=20'),
          api('/api/openjarvis/learning'),
        ]);
        if (trRes.status === 'fulfilled') ojState.traces = trRes.value.traces || [];
        if (lrRes.status === 'fulfilled') ojState.learningData = lrRes.value;
      } else if (tab === 'connectors') {
        const [catRes, digRes] = await Promise.allSettled([
          api('/api/openjarvis/catalog'),
          api('/api/openjarvis/digest'),
        ]);
        if (catRes.status === 'fulfilled') ojState.catalog = catRes.value;
        if (digRes.status === 'fulfilled') ojState.digestData = digRes.value;
      } else if (tab === 'security') {
        ojState.securityData = await api('/api/openjarvis/security');
      }
    } catch (err) {
      toast(err.message, 'warn');
    } finally {
      ojState.loading = false;
      renderBody();
    }
  }

  async function open(tab = null) {
    if (tab) ojState.tab = tab;
    const ov = document.getElementById('openjarvisOverlay');
    if (!ov) return;
    document.querySelectorAll('#ojTabs .drawer-jump-btn').forEach((btn) => {
      btn.classList.toggle('is-active', btn.dataset.ojTab === ojState.tab);
    });
    ov.classList.remove('hidden');
    ov.setAttribute('aria-hidden', 'false');
    await loadTabData(ojState.tab);
  }

  function renderCoreTab() {
    const st = ojState.status || {};
    const tel = ojState.telemetry || {};
    const stats = tel.stats || {};
    const energy = tel.energy || {};
    const savings = tel.savings || {};
    const budget = tel.budget?.limits || {};
    const models = ojState.models || [];

    const totalCalls = stats.total_requests ?? savings.total_calls ?? 0;
    const totalTokens = stats.total_tokens ?? savings.total_tokens ?? 0;
    const energyJ = energy.total_energy_j ?? 0;
    const avgPowerW = energy.avg_power_w ?? 0;
    const dollarSaved = savings.dollar_savings ?? savings.total_savings_usd ?? 0;

    return `
      <section class="insp-section">
        <div class="insp-sec-head">
          <span class="hud-kicker">OPENJARVIS DAEMON &amp; HARDWARE RUNTIME</span>
          <span class="insp-key-badge">${st.online ? 'ACTIVE' : 'STANDBY'}</span>
        </div>
        <div class="cap-stat-grid">
          <div class="cap-stat-card">
            <span class="cap-stat-val">${esc(st.engine || 'offline')}</span>
            <span class="cap-stat-lbl">ENGINE</span>
          </div>
          <div class="cap-stat-card">
            <span class="cap-stat-val">${esc(st.model || 'none')}</span>
            <span class="cap-stat-lbl">ACTIVE MODEL</span>
          </div>
          <div class="cap-stat-card">
            <span class="cap-stat-val">${st.rustReady ? 'RUST OK' : 'INACTIVE'}</span>
            <span class="cap-stat-lbl">RUST FTS5</span>
          </div>
          <div class="cap-stat-card">
            <span class="cap-stat-val">${st.speechReady ? 'STT' : '-'}/${st.ttsReady ? 'TTS' : '-'}</span>
            <span class="cap-stat-lbl">SPEECH ENGINE</span>
          </div>
        </div>
        <div style="font-family:var(--hud-font-mono);font-size:10px;color:var(--hud-muted);">
          Endpoint: <code>${esc(st.baseUrl || 'http://127.0.0.1:8000')}</code> ·
          Version: <strong>${esc(st.version || 'local')}</strong> ·
          PID: <strong>${esc(st.managedPid || (st.online ? 'external' : 'stopped'))}</strong>
        </div>
        <div class="insp-actions-row">
          <button type="button" class="hud-btn hud-btn-emerald" data-oj-daemon="start">Start Daemon</button>
          <button type="button" class="hud-btn hud-btn-cyan" data-oj-daemon="restart">Restart</button>
          <button type="button" class="hud-btn hud-btn-crimson" data-oj-daemon="stop">Stop</button>
          <button type="button" class="hud-mini-btn" data-oj-daemon="doctor">Run Doctor</button>
          <button type="button" class="hud-mini-btn" data-oj-refresh="core">Refresh</button>
        </div>
        ${ojState.cliOutput ? `<div class="insp-code-box">${esc(ojState.cliOutput)}</div>` : ''}
      </section>

      <section class="insp-section">
        <div class="insp-sec-head">
          <span class="hud-kicker">APPLE SILICON ENERGY, THROUGHPUT &amp; CLOUD SAVINGS</span>
          <button type="button" class="hud-mini-btn" id="ojResetTelemetryBtn">Reset Counters</button>
        </div>
        <div class="cap-stat-grid">
          <div class="cap-stat-card">
            <span class="cap-stat-val">${fmtNum(totalCalls, 0)}</span>
            <span class="cap-stat-lbl">REQUESTS</span>
          </div>
          <div class="cap-stat-card">
            <span class="cap-stat-val">${fmtNum(totalTokens, 0)}</span>
            <span class="cap-stat-lbl">TOKENS</span>
          </div>
          <div class="cap-stat-card">
            <span class="cap-stat-val">${fmtNum(energyJ, 1)} J</span>
            <span class="cap-stat-lbl">${fmtNum(avgPowerW, 1)} W AVG</span>
          </div>
          <div class="cap-stat-card">
            <span class="cap-stat-val">$${fmtNum(dollarSaved, 4)}</span>
            <span class="cap-stat-lbl">EST. SAVINGS</span>
          </div>
        </div>
        <form id="ojBudgetForm" class="insp-grid-2" style="margin-top:4px;">
          <div class="insp-field">
            <label>Max Tokens / Day</label>
            <input name="maxTokensPerDay" type="number" min="0" class="hud-input" placeholder="Unlimited" value="${esc(budget.max_tokens_per_day ?? '')}" />
          </div>
          <div class="insp-field">
            <label>Max Requests / Hour</label>
            <div style="display:flex;gap:6px;">
              <input name="maxRequestsPerHour" type="number" min="0" class="hud-input" placeholder="Unlimited" value="${esc(budget.max_requests_per_hour ?? '')}" />
              <button type="submit" class="hud-btn hud-btn-cyan">Set Budget</button>
            </div>
          </div>
        </form>
      </section>

      <section class="insp-section">
        <div class="insp-sec-head">
          <span class="hud-kicker">LOCAL &amp; CLOUD MODELS (${models.length})</span>
          ${ojState.recommendedModel?.model ? `<span class="insp-key-badge">REC: ${esc(ojState.recommendedModel.model)}</span>` : ''}
        </div>
        <form id="ojPullModelForm" class="repo-clone-form">
          <input id="ojPullModelInput" name="model" type="text" class="hud-input" placeholder="Pull Ollama model (e.g. qwen3:4b, llama3.2:3b)..." required />
          <button type="submit" class="hud-btn hud-btn-cyan">Pull Model</button>
        </form>
        <div style="display:flex;flex-direction:column;gap:6px;">
          ${
            models.length
              ? models
                  .map(
                    (m) => `
                  <div class="insp-item-card">
                    <div class="insp-item-top">
                      <div>
                        <strong>${esc(m.id)}</strong>
                        <span style="font-family:var(--hud-font-mono);font-size:9px;color:var(--hud-muted);margin-left:6px;">${esc(m.owned_by || 'local')}</span>
                      </div>
                      <div class="insp-actions-row">
                        <button type="button" class="hud-mini-btn hud-mini-btn-accent" data-oj-use-model="${esc(m.id)}">Use Model</button>
                        <button type="button" class="hud-mini-btn hud-btn-crimson" data-oj-del-model="${esc(m.id)}">Remove</button>
                      </div>
                    </div>
                  </div>`
                  )
                  .join('')
              : `<div class="insp-code-box">No models listed yet. Start the OpenJarvis daemon or pull an Ollama model above.</div>`
          }
        </div>
      </section>
    `;
  }

  function renderAgentsTab() {
    const data = ojState.agentsData || {};
    const agents = data.agents || [];
    const templates = data.templates || [];
    const detail = ojState.selectedAgentDetail;

    return `
      <section class="insp-section">
        <div class="insp-sec-head">
          <span class="hud-kicker">SPAWN OPENJARVIS AGENT / TEMPLATE</span>
          <span class="insp-key-badge">${agents.length} ACTIVE</span>
        </div>
        <form id="ojCreateAgentForm" style="display:flex;flex-direction:column;gap:8px;">
          <div class="insp-grid-2">
            <div class="insp-field">
              <label>Agent Name</label>
              <input name="name" type="text" class="hud-input" placeholder="research-sentinel" required />
            </div>
            <div class="insp-field">
              <label>Agent Type or Template</label>
              <select name="agentSelection" class="hud-select">
                <option value="type:simple">Type: Simple Chat Agent</option>
                <option value="type:react">Type: Native ReAct Tool Agent</option>
                <option value="type:orchestrator">Type: Orchestrator</option>
                <option value="type:deep_research">Type: Deep Research Agent</option>
                <option value="type:proactive">Type: Proactive Monitor</option>
                ${templates.map((t) => `<option value="tpl:${esc(t.id)}">Template: ${esc(t.name)}</option>`).join('')}
              </select>
            </div>
          </div>
          <div class="insp-actions-row">
            <button type="submit" class="hud-btn hud-btn-emerald">Create Managed Agent</button>
          </div>
        </form>
      </section>

      <section class="insp-section">
        <div class="insp-sec-head">
          <span class="hud-kicker">MANAGED AGENTS &amp; OPERATORS</span>
          <button type="button" class="hud-mini-btn" data-oj-refresh="agents">Refresh</button>
        </div>
        <div style="display:flex;flex-direction:column;gap:6px;">
          ${
            agents.length
              ? agents
                  .map(
                    (ag) => `
                  <div class="insp-item-card">
                    <div class="insp-item-top">
                      <div>
                        <strong>${esc(ag.name)}</strong>
                        <span class="insp-tag" style="margin-left:6px;">${esc(ag.agent_type)}</span>
                        <span class="bot-status-pill is-${esc(ag.status === 'running' ? 'running' : ag.status === 'error' ? 'rate_limited' : 'online')}" style="margin-left:6px;">${esc(ag.status)}</span>
                      </div>
                      <div class="insp-actions-row">
                        <button type="button" class="hud-mini-btn hud-mini-btn-accent" data-oj-agent-act="run" data-oj-agent-id="${esc(ag.id)}">Run</button>
                        <button type="button" class="hud-mini-btn" data-oj-agent-act="${ag.status === 'paused' ? 'resume' : 'pause'}" data-oj-agent-id="${esc(ag.id)}">${ag.status === 'paused' ? 'Resume' : 'Pause'}</button>
                        <button type="button" class="hud-mini-btn" data-oj-agent-inspect="${esc(ag.id)}">Tasks &amp; Chat</button>
                        <button type="button" class="hud-mini-btn hud-btn-crimson" data-oj-agent-del="${esc(ag.id)}">Delete</button>
                      </div>
                    </div>
                    <div style="font-family:var(--hud-font-mono);font-size:9px;color:var(--hud-muted);">
                      Runs: ${ag.total_runs || 0} · Tokens: ${ag.total_tokens || 0} · Activity: ${esc(ag.current_activity || 'idle')}
                    </div>
                  </div>`
                  )
                  .join('')
              : `<div class="insp-code-box">No managed OpenJarvis agents yet. Create one from a type or template above.</div>`
          }
        </div>
      </section>

      ${
        detail?.agent
          ? `
        <section class="insp-section">
          <div class="insp-sec-head">
            <span class="hud-kicker">INSPECTOR: ${esc(detail.agent.name)}</span>
            <span class="insp-key-badge">${(detail.tasks || []).length} TASKS</span>
          </div>
          <form id="ojAgentTaskForm" class="repo-clone-form">
            <input name="description" type="text" class="hud-input" placeholder="Assign a task to ${esc(detail.agent.name)}..." required />
            <button type="submit" class="hud-btn hud-btn-cyan">Add Task</button>
          </form>
          <form id="ojAgentMsgForm" class="repo-clone-form">
            <input name="content" type="text" class="hud-input" placeholder="Send direct message to ${esc(detail.agent.name)}..." required />
            <button type="submit" class="hud-btn hud-btn-emerald">Send</button>
          </form>
          <div class="insp-code-box">${
            (detail.messages || []).length
              ? detail.messages
                  .slice(-8)
                  .map((m) => `[${m.direction === 'user_to_agent' ? 'USER' : 'AGENT'}] ${m.content}`)
                  .join('\n\n')
              : 'No agent messages yet.'
          }</div>
        </section>`
          : ''
      }
    `;
  }

  function renderMemoryTab() {
    const ov = ojState.memoryOverview || {};
    const stats = ov.stats || {};
    const cfg = ov.config || {};
    const results = ojState.memoryResults;

    return `
      <section class="insp-section">
        <div class="insp-sec-head">
          <span class="hud-kicker">SQLITE FTS5 MEMORY ENGINE (RUST-ACCELERATED)</span>
          <span class="insp-key-badge">${cfg.available ? `${stats.entries ?? 0} ENTRIES` : 'UNAVAILABLE'}</span>
        </div>
        <div style="font-family:var(--hud-font-mono);font-size:10px;color:var(--hud-muted);">
          Backend: <strong>${esc(cfg.backend_type || stats.backend || 'sqlite')}</strong> ·
          Top-K: <strong>${cfg.context_top_k ?? 5}</strong> ·
          Context Injection: <strong>${cfg.context_from_memory ? 'Enabled' : 'Manual'}</strong>
        </div>
        <form id="ojMemorySearchForm" class="repo-clone-form">
          <input name="query" type="text" class="hud-input" placeholder="Search OpenJarvis memory..." required />
          <button type="submit" class="hud-btn hud-btn-cyan">Search</button>
        </form>
        ${
          Array.isArray(results)
            ? `<div style="display:flex;flex-direction:column;gap:5px;">
                ${
                  results.length
                    ? results
                        .map(
                          (r) => `
                        <div class="insp-item-card">
                          <div style="font-family:var(--hud-font-mono);font-size:9px;color:var(--hud-emerald);">Score: ${fmtNum(r.score || 0, 3)}</div>
                          <div style="font-size:11px;">${esc(String(r.content || '').slice(0, 400))}</div>
                        </div>`
                        )
                        .join('')
                    : `<div class="insp-code-box">No matching memory entries found.</div>`
                }
              </div>`
            : ''
        }
        <form id="ojMemoryStoreForm" style="display:flex;flex-direction:column;gap:6px;">
          <textarea name="content" class="hud-textarea" style="min-height:54px;" placeholder="Store a persistent fact, architecture note, or decision into OpenJarvis memory..."></textarea>
          <div class="insp-actions-row">
            <button type="submit" class="hud-btn hud-btn-emerald">Store Memory</button>
          </div>
        </form>
        <form id="ojMemoryIndexForm" class="repo-clone-form">
          <input name="path" type="text" class="hud-input" placeholder="Directory or file path to index (leave blank for SHADOW OS workspace)" />
          <button type="submit" class="hud-btn hud-btn-amber">Index Path</button>
        </form>
      </section>

      <section class="insp-section">
        <div class="insp-sec-head">
          <span class="hud-kicker">OPENJARVIS DEEP RESEARCH PIPELINE</span>
          <span class="insp-key-badge">MULTI-SOURCE</span>
        </div>
        <form id="ojResearchForm" style="display:flex;flex-direction:column;gap:8px;">
          <textarea name="query" class="hud-textarea" style="min-height:58px;" placeholder="Ask a deep research question across local files, memory, and web search..." required></textarea>
          <div class="insp-actions-row">
            <button type="submit" class="hud-btn hud-btn-cyan">Run Deep Research</button>
          </div>
        </form>
        ${ojState.researchResult ? `<div class="insp-code-box" style="max-height:240px;">${esc(ojState.researchResult)}</div>` : ''}
      </section>
    `;
  }

  function renderTracesTab() {
    const traces = ojState.traces || [];
    const lr = ojState.learningData || {};
    const optRuns = Array.isArray(lr.optimizeRuns) ? lr.optimizeRuns : [];

    return `
      <section class="insp-section">
        <div class="insp-sec-head">
          <span class="hud-kicker">EXECUTION TRACES &amp; FEEDBACK (${traces.length})</span>
          <button type="button" class="hud-mini-btn" data-oj-refresh="traces">Refresh</button>
        </div>
        <div style="display:flex;flex-direction:column;gap:6px;">
          ${
            traces.length
              ? traces
                  .slice(0, 10)
                  .map(
                    (tr) => `
                  <div class="insp-item-card">
                    <div class="insp-item-top">
                      <div style="min-width:0;">
                        <strong class="hud-ellipsis">${esc(tr.query || tr.id)}</strong>
                        <div style="font-family:var(--hud-font-mono);font-size:9px;color:var(--hud-muted);">
                          ${esc(tr.id)} · ${tr.duration_ms || 0}ms · ${(tr.steps || []).length} steps
                        </div>
                      </div>
                      <div class="insp-actions-row">
                        <button type="button" class="hud-mini-btn hud-mini-btn-accent" data-oj-feedback="1" data-oj-trace-id="${esc(tr.id)}">+1 Good</button>
                        <button type="button" class="hud-mini-btn hud-btn-crimson" data-oj-feedback="0" data-oj-trace-id="${esc(tr.id)}">0 Bad</button>
                        <button type="button" class="hud-mini-btn" data-oj-trace-view="${esc(tr.id)}">Inspect</button>
                      </div>
                    </div>
                  </div>`
                  )
                  .join('')
              : `<div class="insp-code-box">No execution traces recorded yet. Dispatch a prompt to OpenJarvis to generate traces.</div>`
          }
        </div>
        ${ojState.selectedTrace ? `<div class="insp-code-box" style="max-height:200px;">${esc(JSON.stringify(ojState.selectedTrace, null, 2))}</div>` : ''}
      </section>

      <section class="insp-section">
        <div class="insp-sec-head">
          <span class="hud-kicker">CONTINUAL LEARNING, OPTIMIZE &amp; CLI BENCH/EVAL</span>
          <span class="insp-key-badge">${optRuns.length} OPT RUNS</span>
        </div>
        <div class="insp-code-box">${esc(JSON.stringify({ learning: lr.learningStats, policy: lr.policy, feedback: lr.feedbackStats }, null, 2))}</div>
        <form id="ojOptimizeForm" class="repo-clone-form">
          <input name="benchmark" type="text" class="hud-input" placeholder="Benchmark (e.g. mmlu, gsm8k, hotpotqa)" required />
          <button type="submit" class="hud-btn hud-btn-cyan">Start Optimize</button>
        </form>
        <div class="insp-actions-row">
          <button type="button" class="hud-mini-btn" data-oj-cli="telemetry">CLI: Telemetry</button>
          <button type="button" class="hud-mini-btn" data-oj-cli="workflow list">CLI: Workflows</button>
          <button type="button" class="hud-mini-btn" data-oj-cli="eval list">CLI: Evals</button>
          <button type="button" class="hud-mini-btn" data-oj-cli="bench --help">CLI: Bench Help</button>
        </div>
        ${ojState.cliOutput ? `<div class="insp-code-box">${esc(ojState.cliOutput)}</div>` : ''}
      </section>
    `;
  }

  function renderConnectorsTab() {
    const cat = ojState.catalog || {};
    const tools = Array.isArray(cat.tools) ? cat.tools : [];
    const skills = Array.isArray(cat.skills) ? cat.skills : [];
    const connectors = Array.isArray(cat.connectors) ? cat.connectors : [];
    const channels = Array.isArray(cat.channels) ? cat.channels : [];
    const digest = ojState.digestData?.current;

    return `
      <section class="insp-section">
        <div class="insp-sec-head">
          <span class="hud-kicker">MORNING DIGEST &amp; AUDIO BRIEFING</span>
          <div class="insp-actions-row">
            <button type="button" class="hud-mini-btn hud-mini-btn-accent" id="ojGenDigestBtn">Generate Digest</button>
            ${digest ? `<button type="button" class="hud-mini-btn" id="ojSpeakDigestBtn">Speak Briefing</button>` : ''}
          </div>
        </div>
        <div class="insp-code-box" style="max-height:170px;">${
          digest
            ? esc(typeof digest === 'string' ? digest : (digest.summary || digest.content || JSON.stringify(digest, null, 2)))
            : 'No morning digest generated yet. Click "Generate Digest".'
        }</div>
      </section>

      <section class="insp-section">
        <div class="insp-sec-head">
          <span class="hud-kicker">DATA CONNECTORS (${connectors.length})</span>
          <button type="button" class="hud-mini-btn" data-oj-refresh="connectors">Refresh</button>
        </div>
        <div style="display:flex;flex-direction:column;gap:5px;">
          ${
            connectors.length
              ? connectors
                  .map(
                    (c) => `
                  <div class="insp-item-card">
                    <div class="insp-item-top">
                      <div>
                        <strong>${esc(c.name || c.id)}</strong>
                        <span class="insp-tag" style="margin-left:6px;">${esc(c.status || (c.connected ? 'connected' : 'disconnected'))}</span>
                      </div>
                      <div class="insp-actions-row">
                        <button type="button" class="hud-mini-btn hud-mini-btn-accent" data-oj-conn-act="sync" data-oj-conn-id="${esc(c.id)}">Sync</button>
                        <button type="button" class="hud-mini-btn" data-oj-conn-act="${c.connected ? 'disconnect' : 'connect'}" data-oj-conn-id="${esc(c.id)}">${c.connected ? 'Disconnect' : 'Connect'}</button>
                      </div>
                    </div>
                  </div>`
                  )
                  .join('')
              : `<div class="insp-code-box">No connectors reported.</div>`
          }
        </div>
      </section>

      <section class="insp-section">
        <div class="insp-sec-head">
          <span class="hud-kicker">TOOLS (${tools.length}), SKILLS (${skills.length}) &amp; CHANNELS (${channels.length})</span>
        </div>
        <div class="insp-tag-row">
          ${tools.slice(0, 24).map((t) => `<span class="insp-tag">${esc(t.name || t)}</span>`).join('') || '<span class="insp-tag">no tools</span>'}
          ${skills.slice(0, 12).map((s) => `<span class="insp-tag">skill:${esc(s.name || s)}</span>`).join('')}
        </div>
        <form id="ojChannelSendForm" class="repo-clone-form" style="margin-top:4px;">
          <input name="channel" type="text" class="hud-input" style="max-width:130px;" placeholder="channel (e.g. webchat)" required />
          <input name="recipient" type="text" class="hud-input" style="max-width:130px;" placeholder="recipient (optional)" />
          <input name="message" type="text" class="hud-input" placeholder="Send message via OpenJarvis channel..." required />
          <button type="submit" class="hud-btn hud-btn-cyan">Send</button>
        </form>
      </section>
    `;
  }

  function renderSecurityTab() {
    const sec = ojState.securityData || {};
    const scan = sec.scan;
    const approvals = Array.isArray(sec.approvals) ? sec.approvals : [];
    const logs = ojState.status?.logs || [];

    return `
      <section class="insp-section">
        <div class="insp-sec-head">
          <span class="hud-kicker">SECURITY AUDIT &amp; HUMAN-IN-THE-LOOP APPROVALS</span>
          <button type="button" class="hud-mini-btn" data-oj-refresh="security">Re-Scan</button>
        </div>
        <div style="display:flex;flex-direction:column;gap:6px;">
          ${
            approvals.length
              ? approvals
                  .map(
                    (ap) => `
                  <div class="insp-item-card">
                    <div class="insp-item-top">
                      <strong>${esc(ap.tool || ap.action || ap.id)}</strong>
                      <div class="insp-actions-row">
                        <button type="button" class="hud-mini-btn hud-mini-btn-accent" data-oj-approval="approve" data-oj-action-id="${esc(ap.id)}">Approve</button>
                        <button type="button" class="hud-mini-btn hud-btn-crimson" data-oj-approval="deny" data-oj-action-id="${esc(ap.id)}">Deny</button>
                      </div>
                    </div>
                    <div style="font-family:var(--hud-font-mono);font-size:9px;color:var(--hud-muted);">${esc(JSON.stringify(ap.params || ap))}</div>
                  </div>`
                  )
                  .join('')
              : `<div class="insp-code-box">No pending tool approvals.</div>`
          }
        </div>
        <div class="insp-code-box" style="max-height:150px;">${scan ? esc(JSON.stringify(scan, null, 2)) : 'Run security scan when daemon is online.'}</div>
      </section>

      <section class="insp-section">
        <div class="insp-sec-head">
          <span class="hud-kicker">NEURAL SPEECH TESTER (FASTER-WHISPER STT + KOKORO TTS)</span>
        </div>
        <form id="ojTtsTestForm" class="repo-clone-form">
          <input name="text" type="text" class="hud-input" value="SHADOW OS and OpenJarvis intelligence core synchronized and operational." required />
          <button type="submit" class="hud-btn hud-btn-emerald">Synthesize &amp; Play</button>
        </form>
      </section>

      <section class="insp-section">
        <div class="insp-sec-head"><span class="hud-kicker">OPENJARVIS DAEMON LOGS</span></div>
        <div class="insp-code-box">${
          logs.length
            ? logs.map((l) => `[${new Date(l.ts).toLocaleTimeString([], { hour12: false })}] ${l.line}`).join('\n')
            : 'No daemon logs captured yet.'
        }</div>
      </section>
    `;
  }

  function renderBody() {
    const body = document.getElementById('openjarvisBody');
    if (!body) return;
    if (ojState.loading && !ojState.status) {
      body.innerHTML = `<div class="insp-code-box">Connecting to OpenJarvis intelligence core...</div>`;
      return;
    }
    if (ojState.tab === 'core') body.innerHTML = renderCoreTab();
    else if (ojState.tab === 'agents') body.innerHTML = renderAgentsTab();
    else if (ojState.tab === 'memory') body.innerHTML = renderMemoryTab();
    else if (ojState.tab === 'traces') body.innerHTML = renderTracesTab();
    else if (ojState.tab === 'connectors') body.innerHTML = renderConnectorsTab();
    else body.innerHTML = renderSecurityTab();
  }

  function bindEvents() {
    document.getElementById('closeOpenJarvisBtn')?.addEventListener('click', close);
    document.getElementById('openjarvisOverlay')?.addEventListener('click', (e) => {
      if (e.target.id === 'openjarvisOverlay') close();
    });

    document.getElementById('ojTabs')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-oj-tab]');
      if (!btn) return;
      open(btn.dataset.ojTab);
    });

    const body = document.getElementById('openjarvisBody');
    body?.addEventListener('click', async (e) => {
      const refreshTab = e.target.closest('[data-oj-refresh]')?.dataset.ojRefresh;
      if (refreshTab) {
        await loadTabData(refreshTab);
        return;
      }

      const daemonAct = e.target.closest('[data-oj-daemon]')?.dataset.ojDaemon;
      if (daemonAct) {
        try {
          toast(`Executing OpenJarvis daemon ${daemonAct}...`, 'info');
          const res = await api(`/api/openjarvis/daemon/${daemonAct}`, 'POST', {});
          if (daemonAct === 'doctor') {
            ojState.cliOutput = res.result?.stdout || res.result?.stderr || JSON.stringify(res.result, null, 2);
            renderBody();
          } else {
            if (res.state) applyServerState(res.state);
            await loadTabData('core');
          }
          toast(`OpenJarvis ${daemonAct} complete.`, 'good');
        } catch (err) {
          toast(err.message, 'error');
        }
        return;
      }

      if (e.target.id === 'ojResetTelemetryBtn') {
        try {
          await api('/api/openjarvis/telemetry/reset', 'POST', {});
          await loadTabData('core');
          toast('OpenJarvis telemetry reset.', 'info');
        } catch (err) {
          toast(err.message, 'error');
        }
        return;
      }

      const useModel = e.target.closest('[data-oj-use-model]')?.dataset.ojUseModel;
      if (useModel) {
        try {
          const res = await api('/api/capabilities', 'PATCH', {
            openjarvis: { defaultModel: useModel },
          });
          applyServerState(res.state);
          toast(`Default OpenJarvis model set to ${useModel}`, 'good');
        } catch (err) {
          toast(err.message, 'error');
        }
        return;
      }

      const delModel = e.target.closest('[data-oj-del-model]')?.dataset.ojDelModel;
      if (delModel) {
        try {
          await api(`/api/openjarvis/models/${encodeURIComponent(delModel)}`, 'DELETE');
          await loadTabData('core');
          toast(`Removed model ${delModel}`, 'info');
        } catch (err) {
          toast(err.message, 'error');
        }
        return;
      }

      const agentBtn = e.target.closest('[data-oj-agent-act]');
      if (agentBtn) {
        const { ojAgentAct, ojAgentId } = agentBtn.dataset;
        try {
          await api(`/api/openjarvis/agents/${encodeURIComponent(ojAgentId)}/${ojAgentAct}`, 'POST', {});
          await loadTabData('agents');
          toast(`Agent ${ojAgentAct} executed.`, 'good');
        } catch (err) {
          toast(err.message, 'error');
        }
        return;
      }

      const inspectAgent = e.target.closest('[data-oj-agent-inspect]')?.dataset.ojAgentInspect;
      if (inspectAgent) {
        ojState.selectedAgentId = inspectAgent;
        await loadTabData('agents');
        return;
      }

      const delAgent = e.target.closest('[data-oj-agent-del]')?.dataset.ojAgentDel;
      if (delAgent) {
        try {
          await api(`/api/openjarvis/agents/${encodeURIComponent(delAgent)}`, 'DELETE');
          if (ojState.selectedAgentId === delAgent) {
            ojState.selectedAgentId = null;
            ojState.selectedAgentDetail = null;
          }
          await loadTabData('agents');
          toast('Managed agent deleted.', 'info');
        } catch (err) {
          toast(err.message, 'error');
        }
        return;
      }

      const fbBtn = e.target.closest('[data-oj-feedback]');
      if (fbBtn) {
        try {
          await api('/api/openjarvis/feedback', 'POST', {
            traceId: fbBtn.dataset.ojTraceId,
            score: Number(fbBtn.dataset.ojFeedback),
          });
          toast('Feedback recorded for OpenJarvis learning loop.', 'good');
          await loadTabData('traces');
        } catch (err) {
          toast(err.message, 'error');
        }
        return;
      }

      const viewTrace = e.target.closest('[data-oj-trace-view]')?.dataset.ojTraceView;
      if (viewTrace) {
        try {
          ojState.selectedTrace = await api(`/api/openjarvis/traces/${encodeURIComponent(viewTrace)}`);
          renderBody();
        } catch (err) {
          toast(err.message, 'error');
        }
        return;
      }

      const cliCmd = e.target.closest('[data-oj-cli]')?.dataset.ojCli;
      if (cliCmd) {
        try {
          const res = await api('/api/openjarvis/cli', 'POST', { args: cliCmd.split(' ') });
          ojState.cliOutput = res.result?.stdout || res.result?.stderr || 'No output';
          renderBody();
        } catch (err) {
          toast(err.message, 'error');
        }
        return;
      }

      if (e.target.id === 'ojGenDigestBtn') {
        try {
          await api('/api/openjarvis/digest/generate', 'POST', {});
          await loadTabData('connectors');
          toast('Morning digest generated.', 'good');
        } catch (err) {
          toast(err.message, 'error');
        }
        return;
      }

      if (e.target.id === 'ojSpeakDigestBtn') {
        const d = ojState.digestData?.current;
        const text = typeof d === 'string' ? d : (d?.summary || d?.content || '');
        if (text) await speakText(text);
        return;
      }

      const connBtn = e.target.closest('[data-oj-conn-act]');
      if (connBtn) {
        try {
          await api(
            `/api/openjarvis/connectors/${encodeURIComponent(connBtn.dataset.ojConnId)}/${connBtn.dataset.ojConnAct}`,
            'POST',
            {}
          );
          await loadTabData('connectors');
          toast(`Connector ${connBtn.dataset.ojConnAct} complete.`, 'good');
        } catch (err) {
          toast(err.message, 'error');
        }
        return;
      }

      const appBtn = e.target.closest('[data-oj-approval]');
      if (appBtn) {
        try {
          await api(
            `/api/openjarvis/approvals/${encodeURIComponent(appBtn.dataset.ojActionId)}/${appBtn.dataset.ojApproval}`,
            'POST',
            {}
          );
          await loadTabData('security');
          toast(`Action ${appBtn.dataset.ojApproval}d.`, 'info');
        } catch (err) {
          toast(err.message, 'error');
        }
      }
    });

    body?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      try {
        if (e.target.id === 'ojBudgetForm') {
          const maxTokens = fd.get('maxTokensPerDay') ? Number(fd.get('maxTokensPerDay')) : null;
          const maxReqs = fd.get('maxRequestsPerHour') ? Number(fd.get('maxRequestsPerHour')) : null;
          await api('/api/openjarvis/budget', 'PUT', {
            maxTokensPerDay: maxTokens,
            maxRequestsPerHour: maxReqs,
          });
          toast('OpenJarvis budget limits updated.', 'good');
        } else if (e.target.id === 'ojPullModelForm') {
          const model = String(fd.get('model') || '').trim();
          toast(`Pulling ${model}...`, 'info');
          await api('/api/openjarvis/models/pull', 'POST', { model });
          await loadTabData('core');
          toast(`Model ${model} pulled.`, 'good');
        } else if (e.target.id === 'ojCreateAgentForm') {
          const sel = String(fd.get('agentSelection') || 'type:simple');
          const payload = { name: String(fd.get('name') || '').trim() };
          if (sel.startsWith('tpl:')) payload.templateId = sel.slice(4);
          else payload.agentType = sel.slice(5);
          await api('/api/openjarvis/agents', 'POST', payload);
          await loadTabData('agents');
          toast('Managed agent created.', 'good');
        } else if (e.target.id === 'ojAgentTaskForm' && ojState.selectedAgentId) {
          await api(`/api/openjarvis/agents/${encodeURIComponent(ojState.selectedAgentId)}/tasks`, 'POST', {
            description: String(fd.get('description') || '').trim(),
          });
          await loadTabData('agents');
          toast('Task added.', 'good');
        } else if (e.target.id === 'ojAgentMsgForm' && ojState.selectedAgentId) {
          await api(`/api/openjarvis/agents/${encodeURIComponent(ojState.selectedAgentId)}/messages`, 'POST', {
            content: String(fd.get('content') || '').trim(),
          });
          await loadTabData('agents');
          toast('Message delivered.', 'good');
        } else if (e.target.id === 'ojMemorySearchForm') {
          const res = await api('/api/openjarvis/memory/search', 'POST', {
            query: String(fd.get('query') || '').trim(),
          });
          ojState.memoryResults = res.results || [];
          renderBody();
        } else if (e.target.id === 'ojMemoryStoreForm') {
          await api('/api/openjarvis/memory/store', 'POST', {
            content: String(fd.get('content') || '').trim(),
            metadata: { source: 'shadow-os-studio' },
          });
          await loadTabData('memory');
          toast('Stored in OpenJarvis SQLite FTS5 memory.', 'good');
        } else if (e.target.id === 'ojMemoryIndexForm') {
          const p = String(fd.get('path') || '').trim();
          const res = await api('/api/openjarvis/memory/index', 'POST', p ? { path: p } : {});
          await loadTabData('memory');
          toast(`Indexed ${res.chunks_indexed || 0} chunks.`, 'good');
        } else if (e.target.id === 'ojResearchForm') {
          toast('Running Deep Research...', 'info');
          const res = await api('/api/openjarvis/research', 'POST', {
            query: String(fd.get('query') || '').trim(),
          });
          const r = res.research;
          ojState.researchResult = r?.report || r?.summary || r?.answer || JSON.stringify(r, null, 2);
          renderBody();
          toast('Deep Research complete.', 'good');
        } else if (e.target.id === 'ojOptimizeForm') {
          await api('/api/openjarvis/optimize/runs', 'POST', {
            benchmark: String(fd.get('benchmark') || '').trim(),
          });
          await loadTabData('traces');
          toast('Optimization run started.', 'good');
        } else if (e.target.id === 'ojChannelSendForm') {
          await api('/api/openjarvis/channels/send', 'POST', {
            channel: String(fd.get('channel') || '').trim(),
            recipient: String(fd.get('recipient') || '').trim(),
            message: String(fd.get('message') || '').trim(),
          });
          toast('Channel message sent.', 'good');
        } else if (e.target.id === 'ojTtsTestForm') {
          await speakText(String(fd.get('text') || '').trim());
        }
      } catch (err) {
        toast(err.message, 'error');
      }
    });
  }

  return {
    open,
    close,
    isOpen,
    bindEvents,
    updateHeaderBadge,
  };
}
