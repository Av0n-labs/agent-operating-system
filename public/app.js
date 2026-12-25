import { createOpenJarvisStudio } from '/openjarvis-studio.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const BOT_ORDER = ['claude', 'muse', 'gpt', 'grok', 'gemini'];
const WEDGE_ITEMS = [
  { label: 'CLAUDE', action: 'bot:claude' },
  { label: 'MUSE', action: 'bot:muse' },
  { label: 'GPT', action: 'bot:gpt' },
  { label: 'GROK', action: 'bot:grok' },
  { label: 'GEMINI', action: 'bot:gemini' },
  { label: 'ANTIGRAV', action: 'bot:antigravity' },
  { label: 'MCP', action: 'tab:MCP' },
  { label: 'SKILLS', action: 'tab:SKILLS' },
  { label: 'PLUGINS', action: 'inspector:inspPluginsSection' },
  { label: 'PROMPT', action: 'focus:prompt' },
  { label: 'RUN', action: 'tab:RUNS' },
  { label: 'PAUSE', action: 'pause:active' },
  { label: 'LAUNCH', action: 'launch' },
  { label: 'REPOS', action: 'repos' },
  { label: 'PROBE', action: 'probe' },
  { label: 'CONFIG', action: 'inspector:inspConfigSection' },
];

const ACCENT_PALETTES = {
  stark: {
    bg: '#07080d',
    surfaceRgb: '17, 20, 28',
    text: '#eef0f5',
    muted: '#7a8296',
    primary: '#38bdf8',
    soft: 'rgba(56, 189, 248, 0.24)',
    faint: 'rgba(56, 189, 248, 0.08)',
    rgb: '56, 189, 248',
    secondary: '#4cc38a',
    secondaryRgb: '76, 195, 138',
  },
  cyan: {
    bg: '#030a12',
    surfaceRgb: '8, 22, 34',
    text: '#e6fbff',
    muted: '#7eb2c9',
    primary: '#22d3ee',
    soft: 'rgba(34, 211, 238, 0.34)',
    faint: 'rgba(34, 211, 238, 0.11)',
    rgb: '34, 211, 238',
    secondary: '#34d399',
    secondaryRgb: '52, 211, 153',
  },
  emerald: {
    bg: '#030d0a',
    surfaceRgb: '7, 22, 17',
    text: '#e8fff6',
    muted: '#7eb59f',
    primary: '#34d399',
    soft: 'rgba(52, 211, 153, 0.34)',
    faint: 'rgba(52, 211, 153, 0.11)',
    rgb: '52, 211, 153',
    secondary: '#38bdf8',
    secondaryRgb: '56, 189, 248',
  },
  amber: {
    bg: '#0c0904',
    surfaceRgb: '22, 16, 8',
    text: '#fff7e8',
    muted: '#bfa67a',
    primary: '#fbbf24',
    soft: 'rgba(251, 191, 36, 0.34)',
    faint: 'rgba(251, 191, 36, 0.11)',
    rgb: '251, 191, 36',
    secondary: '#38bdf8',
    secondaryRgb: '56, 189, 248',
  },
  violet: {
    bg: '#070512',
    surfaceRgb: '16, 11, 30',
    text: '#f3edff',
    muted: '#a494c7',
    primary: '#a78bfa',
    soft: 'rgba(167, 139, 250, 0.34)',
    faint: 'rgba(167, 139, 250, 0.11)',
    rgb: '167, 139, 250',
    secondary: '#f472b6',
    secondaryRgb: '244, 114, 182',
  },
  crimson: {
    bg: '#0b0408',
    surfaceRgb: '22, 8, 15',
    text: '#ffeef3',
    muted: '#c28a9b',
    primary: '#fb7185',
    soft: 'rgba(251, 113, 133, 0.34)',
    faint: 'rgba(251, 113, 133, 0.11)',
    rgb: '251, 113, 133',
    secondary: '#fbbf24',
    secondaryRgb: '251, 191, 36',
  },
  ember: {
    bg: '#0a0505',
    surfaceRgb: '22, 10, 9',
    text: '#fff3eb',
    muted: '#bf8e7e',
    primary: '#f97316',
    soft: 'rgba(249, 115, 22, 0.34)',
    faint: 'rgba(249, 115, 22, 0.11)',
    rgb: '249, 115, 22',
    secondary: '#facc15',
    secondaryRgb: '250, 204, 21',
  },
};

const ui = {
  serverState: null,
  sseConnected: false,
  activeTab: 'COMMAND',
  selectedBotId: 'claude',
  logFilter: 'all',
  inspectorBotId: null,
  eventSource: null,
  leftPanelOpen: true,
  rightPanelOpen: true,
  initialPrefsApplied: false,
  capTab: 'backends',
  attachedObsidianNote: null,
  lastOutputText: '',
  lastOutputBot: '',
  voiceListening: false,
  voiceRecognition: null,
  voiceRecorder: null,
  voiceStream: null,
  realtimePc: null,
  obsidianNotes: [],
  obsidianPreview: null,
  obsidianQuery: '',
  centerMessages: [],
  hubExpandedView: false,
  chatPinnedToBottom: true,
  chatScrollAnimFrame: null,
  chatScrollTargetTop: 0,
  chatRevealTimers: new Map(),
};

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function toast(msg, kind = 'info') {
  const container = document.getElementById('toastContainer');
  if (!container) return;
  while (container.children.length >= 2) {
    container.firstElementChild?.remove();
  }
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = msg;
  container.appendChild(el);
  setTimeout(() => el.remove(), 3800);
}

async function api(url, method = 'GET', body = null) {
  const opts = { method, headers: {} };
  if (body !== null) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(url, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `Request failed (${res.status})`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

const ojStudio = createOpenJarvisStudio({
  api,
  toast,
  applyServerState: (next) => applyServerState(next),
  speakText: (txt) => speakText(txt),
});

function formatHms(totalSec) {
  const sec = Math.max(0, Math.floor(Number(totalSec) || 0));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return [h, m, s].map((v) => String(v).padStart(2, '0')).join(':');
}

function formatMmSs(msRemaining) {
  const sec = Math.max(0, Math.ceil(msRemaining / 1000));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function formatShortTokens(n) {
  const num = Number(n) || 0;
  if (num >= 1000000) return `${(num / 1000000).toFixed(1)}M`;
  if (num >= 1000) return `${(num / 1000).toFixed(1)}K`;
  return String(num);
}

function getBots() {
  const list = ui.serverState?.bots || ui.serverState?.agents || [];
  const map = new Map(list.map((b) => [b.id, b]));
  return BOT_ORDER.map((id) => map.get(id)).filter(Boolean);
}

function getAllTrackedBots() {
  const list = getBots();
  const ag = ui.serverState?.antigravity;
  return ag ? [...list, ag] : list;
}

function getBot(botId) {
  if (botId === 'antigravity') {
    return ui.serverState?.antigravity || null;
  }
  return getBots().find((b) => b.id === botId) || null;
}

function getActiveRun() {
  const runs = ui.serverState?.runs || [];
  if (!runs.length) return null;
  return runs.find((r) => r.id === ui.serverState?.activeRunId) || runs[0];
}

function svgEl(tag, attrs = {}, text = null) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, String(v));
  }
  if (text !== null) {
    el.textContent = text;
  }
  return el;
}

function polar(cx, cy, r, deg) {
  const rad = (deg * Math.PI) / 180;
  return {
    x: cx + r * Math.cos(rad),
    y: cy + r * Math.sin(rad),
  };
}

function annularWedgePath(cx, cy, rIn, rOut, startDeg, endDeg) {
  const p1 = polar(cx, cy, rOut, startDeg);
  const p2 = polar(cx, cy, rOut, endDeg);
  const p3 = polar(cx, cy, rIn, endDeg);
  const p4 = polar(cx, cy, rIn, startDeg);
  return [
    `M ${p1.x.toFixed(2)} ${p1.y.toFixed(2)}`,
    `A ${rOut} ${rOut} 0 0 1 ${p2.x.toFixed(2)} ${p2.y.toFixed(2)}`,
    `L ${p3.x.toFixed(2)} ${p3.y.toFixed(2)}`,
    `A ${rIn} ${rIn} 0 0 0 ${p4.x.toFixed(2)} ${p4.y.toFixed(2)}`,
    'Z',
  ].join(' ');
}

function getActiveInsightBot() {
  const allBots = getAllTrackedBots();
  const runningBot = allBots.find((b) => b.status === 'running');
  if (runningBot) return runningBot;
  const activeRun = getActiveRun();
  if (activeRun && activeRun.status === 'running') {
    const step = activeRun.steps?.[activeRun.currentStepIndex];
    const stepBot = step ? getBot(step.botId || step.assignedAgentId) : null;
    if (stepBot) return stepBot;
  }
  return getBot(ui.selectedBotId) || allBots[0] || null;
}

/* ============================================================================
   CENTER BORDERLESS REPLY STREAM, HUB SHIFT & SMOOTH HISTORY SCROLL
   ============================================================================ */
function syncCenterHubState() {
  const zone5 = document.getElementById('zone5CenterCore');
  if (!zone5) return;
  const showReplies = ui.centerMessages.length > 0 && !ui.hubExpandedView;
  zone5.classList.toggle('has-replies', showReplies);
}

function syncCenterChatFades() {
  const viewport = document.getElementById('centerChatViewport');
  if (!viewport) return;
  const maxScroll = Math.max(0, viewport.scrollHeight - viewport.clientHeight);
  const topVanish = maxScroll > 6 && viewport.scrollTop > 6;
  const bottomFade = maxScroll > 6 && viewport.scrollTop < maxScroll - 6;
  viewport.classList.toggle('has-top-vanish', topVanish);
  viewport.classList.toggle('has-bottom-fade', bottomFade);
}

function stopCenterChatScrollAnim() {
  if (ui.chatScrollAnimFrame) {
    cancelAnimationFrame(ui.chatScrollAnimFrame);
    ui.chatScrollAnimFrame = null;
  }
}

function animateCenterChatScrollTo(targetTop) {
  const viewport = document.getElementById('centerChatViewport');
  if (!viewport) return;
  const maxScroll = Math.max(0, viewport.scrollHeight - viewport.clientHeight);
  ui.chatScrollTargetTop = Math.max(0, Math.min(maxScroll, targetTop));

  if (ui.chatScrollAnimFrame) return;

  const step = () => {
    const vp = document.getElementById('centerChatViewport');
    if (!vp) {
      ui.chatScrollAnimFrame = null;
      return;
    }
    const clampedMax = Math.max(0, vp.scrollHeight - vp.clientHeight);
    const goal = Math.max(0, Math.min(clampedMax, ui.chatScrollTargetTop));
    const current = vp.scrollTop;
    const diff = goal - current;

    if (Math.abs(diff) <= 0.75) {
      vp.scrollTop = goal;
      ui.chatScrollAnimFrame = null;
      syncCenterChatFades();
      return;
    }

    vp.scrollTop = current + diff * 0.24;
    syncCenterChatFades();
    ui.chatScrollAnimFrame = requestAnimationFrame(step);
  };

  ui.chatScrollAnimFrame = requestAnimationFrame(step);
}

function scrollCenterChatToBottom({ smooth = true } = {}) {
  const viewport = document.getElementById('centerChatViewport');
  if (!viewport) return;
  const maxScroll = Math.max(0, viewport.scrollHeight - viewport.clientHeight);
  if (smooth) {
    animateCenterChatScrollTo(maxScroll);
  } else {
    stopCenterChatScrollAnim();
    viewport.scrollTop = maxScroll;
    ui.chatScrollTargetTop = maxScroll;
    syncCenterChatFades();
  }
}

function createChatTurnElement(turn) {
  const wrap = document.createElement('div');
  wrap.className = 'chat-turn';
  wrap.dataset.turnId = turn.id;

  const userLine = document.createElement('div');
  userLine.className = 'chat-user-line';
  const prefix = document.createElement('span');
  prefix.className = 'chat-user-prefix';
  prefix.textContent = '›';
  const promptText = document.createTextNode(turn.prompt);
  userLine.appendChild(prefix);
  userLine.appendChild(promptText);
  wrap.appendChild(userLine);

  const repliesHost = document.createElement('div');
  repliesHost.className = 'chat-replies-host';
  wrap.appendChild(repliesHost);

  return wrap;
}

function populateTurnReplies(turnEl, turn, { animateReveal = false } = {}) {
  const host = turnEl?.querySelector('.chat-replies-host');
  if (!host) return;

  const existingTimer = ui.chatRevealTimers.get(turn.id);
  if (existingTimer) {
    cancelAnimationFrame(existingTimer);
    ui.chatRevealTimers.delete(turn.id);
  }

  host.innerHTML = '';

  if (turn.pending) {
    const block = document.createElement('div');
    block.className = 'chat-reply-block';
    const meta = document.createElement('div');
    meta.className = 'chat-reply-meta';
    meta.textContent = `${turn.targetLabel || 'SHADOW'} · ROUTING`;
    const body = document.createElement('div');
    body.className = 'chat-reply-text is-pending';
    body.textContent = 'Thinking...';
    block.appendChild(meta);
    block.appendChild(body);
    host.appendChild(block);
    return;
  }

  const replyList = Array.isArray(turn.replies) ? turn.replies : [];
  const revealTargets = [];

  for (const r of replyList) {
    const block = document.createElement('div');
    block.className = 'chat-reply-block';

    const meta = document.createElement('div');
    meta.className = `chat-reply-meta${r.isError ? ' is-error' : ''}`;
    const metaParts = [r.label || 'SHADOW'];
    if (typeof r.latencyMs === 'number' && r.latencyMs > 0) metaParts.push(`${r.latencyMs}ms`);
    meta.textContent = metaParts.join(' · ');

    const body = document.createElement('div');
    body.className = `chat-reply-text${r.isError ? ' is-error' : ''}`;
    const fullText = String(r.text || '').trim() || (r.isError ? 'Request failed.' : '(empty response)');

    if (animateReveal && !r.isError && fullText.length > 24) {
      body.textContent = '';
      revealTargets.push({ el: body, text: fullText, pos: 0 });
    } else {
      body.textContent = fullText;
    }

    block.appendChild(meta);
    block.appendChild(body);
    host.appendChild(block);
  }

  if (revealTargets.length > 0) {
    let idx = 0;
    const tickReveal = () => {
      while (idx < revealTargets.length && revealTargets[idx].pos >= revealTargets[idx].text.length) {
        idx += 1;
      }
      if (idx >= revealTargets.length) {
        ui.chatRevealTimers.delete(turn.id);
        if (ui.chatPinnedToBottom) scrollCenterChatToBottom({ smooth: true });
        else syncCenterChatFades();
        return;
      }
      const item = revealTargets[idx];
      const stepChars = Math.max(8, Math.ceil(item.text.length / 18));
      item.pos = Math.min(item.text.length, item.pos + stepChars);
      item.el.textContent = item.text.slice(0, item.pos);

      if (ui.chatPinnedToBottom) {
        const vp = document.getElementById('centerChatViewport');
        if (vp) {
          const maxS = Math.max(0, vp.scrollHeight - vp.clientHeight);
          ui.chatScrollTargetTop = maxS;
          vp.scrollTop = vp.scrollTop + (maxS - vp.scrollTop) * 0.35;
        }
      }
      syncCenterChatFades();

      const rafId = requestAnimationFrame(tickReveal);
      ui.chatRevealTimers.set(turn.id, rafId);
    };
    const rafId = requestAnimationFrame(tickReveal);
    ui.chatRevealTimers.set(turn.id, rafId);
  }
}

function addCenterTurn({ prompt, targetLabel = 'SHADOW' }) {
  const turn = {
    id: `turn-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    prompt: String(prompt || '').trim(),
    targetLabel,
    pending: true,
    replies: [],
  };
  ui.centerMessages.push(turn);
  if (ui.centerMessages.length > 40) {
    ui.centerMessages = ui.centerMessages.slice(-40);
  }
  ui.hubExpandedView = false;
  ui.chatPinnedToBottom = true;
  syncCenterHubState();

  const stream = document.getElementById('centerChatStream');
  if (stream) {
    while (stream.children.length >= 40) {
      stream.firstElementChild?.remove();
    }
    const turnEl = createChatTurnElement(turn);
    populateTurnReplies(turnEl, turn, { animateReveal: false });
    stream.appendChild(turnEl);
    requestAnimationFrame(() => scrollCenterChatToBottom({ smooth: true }));
  }
  return turn.id;
}

function resolveCenterTurn(turnId, replies) {
  const turn = ui.centerMessages.find((t) => t.id === turnId);
  if (!turn) return;
  turn.pending = false;
  turn.replies = replies;
  ui.hubExpandedView = false;
  syncCenterHubState();

  const stream = document.getElementById('centerChatStream');
  const turnEl = stream?.querySelector(`[data-turn-id="${turnId}"]`);
  if (turnEl) {
    populateTurnReplies(turnEl, turn, { animateReveal: true });
    if (ui.chatPinnedToBottom) {
      requestAnimationFrame(() => scrollCenterChatToBottom({ smooth: true }));
    } else {
      syncCenterChatFades();
    }
  }
}

function initCenterChatScroll() {
  const viewport = document.getElementById('centerChatViewport');
  const zone5 = document.getElementById('zone5CenterCore');
  if (!viewport) return;

  viewport.addEventListener(
    'wheel',
    (e) => {
      const maxScroll = Math.max(0, viewport.scrollHeight - viewport.clientHeight);
      if (maxScroll <= 1) return;
      e.preventDefault();

      let delta = e.deltaY;
      if (e.deltaMode === 1) delta *= 28;
      else if (e.deltaMode === 2) delta *= viewport.clientHeight;

      const base = ui.chatScrollAnimFrame ? ui.chatScrollTargetTop : viewport.scrollTop;
      const next = Math.max(0, Math.min(maxScroll, base + delta));
      ui.chatPinnedToBottom = next >= maxScroll - 24;
      animateCenterChatScrollTo(next);
    },
    { passive: false }
  );

  viewport.addEventListener(
    'scroll',
    () => {
      if (!ui.chatScrollAnimFrame) {
        const maxScroll = Math.max(0, viewport.scrollHeight - viewport.clientHeight);
        ui.chatPinnedToBottom = viewport.scrollTop >= maxScroll - 24;
        ui.chatScrollTargetTop = viewport.scrollTop;
      }
      syncCenterChatFades();
    },
    { passive: true }
  );

  zone5?.addEventListener('transitionend', (e) => {
    if (e.target === zone5 || e.target.id === 'shadowCoreSvg') {
      if (ui.chatPinnedToBottom) {
        scrollCenterChatToBottom({ smooth: true });
      } else {
        syncCenterChatFades();
      }
    }
  });

  window.addEventListener('resize', () => {
    if (ui.chatPinnedToBottom) {
      scrollCenterChatToBottom({ smooth: false });
    } else {
      syncCenterChatFades();
    }
  });
}

/* ============================================================================
   STATIC SHELL INITIALIZERS (RUN ONCE ON LOAD)
   ============================================================================ */
function initCoreSvg() {
  const svg = document.getElementById('shadowCoreSvg');
  if (!svg) return;
  svg.innerHTML = '';

  // Outer azimuth ticks & calibration rings (single neutral Ink ramp + Ice-Blue dial)
  const tickGroup = svgEl('g', { id: 'coreAzimuthTicks', opacity: '0.62' });
  for (let i = 0; i < 72; i += 1) {
    const deg = i * 5;
    const isMajor = i % 6 === 0;
    const r1 = isMajor ? 248 : 254;
    const r2 = 260;
    const p1 = polar(300, 300, r1, deg);
    const p2 = polar(300, 300, r2, deg);
    tickGroup.appendChild(svgEl('line', {
      x1: p1.x.toFixed(1),
      y1: p1.y.toFixed(1),
      x2: p2.x.toFixed(1),
      y2: p2.y.toFixed(1),
      stroke: isMajor ? 'var(--hud-cyan)' : 'var(--hud-hairline-strong)',
      'stroke-width': isMajor ? '1.4' : '0.8',
    }));
  }
  svg.appendChild(tickGroup);

  // Subtle calibration axis ticks
  svg.appendChild(svgEl('line', { x1: 300, y1: 36, x2: 300, y2: 88, stroke: 'var(--hud-hairline-strong)', 'stroke-width': 1 }));
  svg.appendChild(svgEl('line', { x1: 300, y1: 512, x2: 300, y2: 564, stroke: 'var(--hud-hairline-strong)', 'stroke-width': 1 }));

  // Outer frame rings
  svg.appendChild(svgEl('circle', {
    cx: 300, cy: 300, r: 244, fill: 'none', stroke: 'var(--hud-hairline-strong)', 'stroke-width': 1.2,
  }));
  svg.appendChild(svgEl('circle', {
    cx: 300, cy: 300, r: 226, fill: 'none', stroke: 'var(--hud-cyan)', 'stroke-width': 1.2,
    'stroke-dasharray': '14 6 4 6', opacity: '0.45', class: 'spin-slow',
  }));
  svg.appendChild(svgEl('circle', {
    cx: 300, cy: 300, r: 210, fill: 'rgba(var(--hud-surface-rgb), 0.35)', stroke: 'var(--hud-hairline)', 'stroke-width': 1,
  }));

  // 16 Interactive Wedge Segments
  const wedgesGroup = svgEl('g', { id: 'coreWedgesGroup' });
  WEDGE_ITEMS.forEach((item, idx) => {
    const centerDeg = -90 + idx * 22.5;
    const startDeg = centerDeg - 10.2;
    const endDeg = centerDeg + 10.2;
    const g = svgEl('g', {
      class: 'core-wedge',
      'data-wedge-action': item.action,
      role: 'button',
      tabindex: '0',
      'aria-label': item.label,
    });
    g.appendChild(svgEl('path', {
      class: 'core-wedge-path',
      d: annularWedgePath(300, 300, 158, 204, startDeg, endDeg),
      fill: 'rgba(var(--hud-surface-rgb), 0.85)',
      stroke: 'var(--hud-hairline)',
      'stroke-width': 1,
    }));
    const lp = polar(300, 300, 181, centerDeg);
    const normDeg = ((centerDeg % 360) + 360) % 360;
    const rot = normDeg > 0 && normDeg < 180 ? centerDeg - 90 : centerDeg + 90;
    g.appendChild(svgEl('text', {
      x: lp.x.toFixed(1),
      y: lp.y.toFixed(1),
      'text-anchor': 'middle',
      'dominant-baseline': 'central',
      'font-size': '7.6',
      'font-weight': '500',
      'letter-spacing': '0.3',
      fill: 'var(--hud-text)',
      transform: `rotate(${rot.toFixed(1)} ${lp.x.toFixed(1)} ${lp.y.toFixed(1)})`,
    }, item.label));
    wedgesGroup.appendChild(g);
  });
  svg.appendChild(wedgesGroup);

  // Inner concentric turbine & active LLM rings (single bright focal instrument)
  svg.appendChild(svgEl('circle', {
    cx: 300, cy: 300, r: 144, fill: 'none', stroke: 'var(--hud-cyan)', 'stroke-width': 4,
    'stroke-dasharray': '16 6', opacity: '0.68', class: 'spin-slow',
  }));
  svg.appendChild(svgEl('circle', {
    id: 'coreQuotaRing',
    cx: 300, cy: 300, r: 130, fill: 'none', stroke: 'var(--hud-emerald)', 'stroke-width': 3.5,
    'stroke-dasharray': (2 * Math.PI * 130).toFixed(1),
    'stroke-dashoffset': '0',
    transform: 'rotate(-90 300 300)',
  }));
  svg.appendChild(svgEl('circle', {
    id: 'coreLoadRing',
    cx: 300, cy: 300, r: 114, fill: 'none', stroke: 'var(--hud-cyan)', 'stroke-width': 3,
    'stroke-dasharray': '220 500',
    class: 'spin-reverse',
  }));
  svg.appendChild(svgEl('circle', {
    cx: 300, cy: 300, r: 96, fill: 'rgba(var(--hud-surface-rgb), 0.96)', stroke: 'var(--hud-hairline-strong)', 'stroke-width': 1.2,
  }));

  // Left Flank: Active LLM Load
  svg.appendChild(svgEl('text', {
    id: 'coreLoadLabel', x: 88, y: 278, 'text-anchor': 'end', 'font-size': '9.5', 'font-weight': '500',
    'letter-spacing': '0.2', fill: 'var(--hud-muted)',
  }, 'Load'));
  svg.appendChild(svgEl('text', {
    id: 'coreLoadValue', x: 88, y: 298, 'text-anchor': 'end', 'font-size': '17', 'font-weight': '600',
    fill: 'var(--hud-text)',
  }, '0%'));
  svg.appendChild(svgEl('rect', {
    x: 12, y: 308, width: 76, height: 4, rx: 2, fill: 'var(--hud-hairline)',
  }));
  svg.appendChild(svgEl('rect', {
    id: 'coreLoadBar', x: 12, y: 308, width: 4, height: 4, rx: 2, fill: 'var(--hud-cyan)',
  }));

  // Right Flank: Active LLM Tokens
  svg.appendChild(svgEl('text', {
    id: 'coreTokenLabel', x: 512, y: 278, 'text-anchor': 'start', 'font-size': '9.5', 'font-weight': '500',
    'letter-spacing': '0.2', fill: 'var(--hud-muted)',
  }, 'Tokens'));
  svg.appendChild(svgEl('text', {
    id: 'coreTokenValue', x: 512, y: 298, 'text-anchor': 'start', 'font-size': '17', 'font-weight': '600',
    fill: 'var(--hud-text)',
  }, '0'));
  svg.appendChild(svgEl('rect', {
    x: 512, y: 308, width: 76, height: 4, rx: 2, fill: 'var(--hud-hairline)',
  }));
  svg.appendChild(svgEl('rect', {
    id: 'coreTokenBar', x: 512, y: 308, width: 4, height: 4, rx: 2, fill: 'var(--hud-emerald)',
  }));

  // Center Ink Core: Active LLM Insight
  svg.appendChild(svgEl('text', {
    id: 'coreStatusCaption', x: 300, y: 266, 'text-anchor': 'middle', 'font-size': '9.5', 'font-weight': '500',
    'letter-spacing': '0.2', fill: 'var(--hud-cyan)',
  }, 'Claude · online'));
  svg.appendChild(svgEl('text', {
    id: 'corePrimaryMetric', x: 300, y: 308, 'text-anchor': 'middle', 'font-size': '32', 'font-weight': '500',
    fill: 'var(--hud-text)',
  }, '0%'));

  svg.appendChild(svgEl('rect', {
    x: 212, y: 328, width: 176, height: 22, rx: 6,
    fill: 'rgba(255, 255, 255, 0.04)', stroke: 'var(--hud-hairline)', 'stroke-width': 1,
  }));
  svg.appendChild(svgEl('text', {
    id: 'coreHostPill', x: 300, y: 342.5, 'text-anchor': 'middle', 'font-size': '9.5', 'font-weight': '500',
    fill: 'var(--hud-secondary)',
  }, '0 tok · 100% quota'));
}

/* ============================================================================
   SELECTIVE DOM RENDERERS (PRESERVE INPUTS & FOCUS)
   ============================================================================ */
function updateZone1And3() {
  const sys = ui.serverState?.system || {};
  const bots = getBots();
  const readyCount = bots.filter((b) => b.status !== 'rate_limited' && b.status !== 'error' && b.status !== 'standby').length;

  const hostEl = document.getElementById('z1Host');
  const platEl = document.getElementById('z1Platform');
  const linkEl = document.getElementById('z1MeshLink');
  const readyEl = document.getElementById('z1BotsReady');
  const syncEl = document.getElementById('z1DiskSync');
  const ojOnline = Boolean(ui.serverState?.openjarvis?.online || ui.serverState?.runtimeInfo?.openjarvisOnline);
  if (hostEl) hostEl.textContent = (sys.hostname || 'shadow-core').toLowerCase();
  if (platEl) platEl.textContent = `${sys.platform || 'darwin'} · ${sys.nodeVersion || 'node'}`;
  if (linkEl) linkEl.textContent = `${bots.length || 5}-bot mesh · ${ui.sseConnected ? 'SSE live' : 'Sync'}`;
  if (readyEl) readyEl.textContent = `Bots ${readyCount}/${bots.length || 5}`;
  if (syncEl) syncEl.textContent = ojOnline ? 'OJ core live' : 'Disk sync';

  const now = new Date();
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const z3Day = document.getElementById('z3Day');
  const z3Month = document.getElementById('z3Month');
  const z3Status = document.getElementById('z3WeekdayStatus');
  const z3Port = document.getElementById('z3Port');
  if (z3Day) z3Day.textContent = String(now.getDate()).padStart(2, '0');
  if (z3Month) z3Month.textContent = months[now.getMonth()];
  if (z3Status) z3Status.textContent = `${days[now.getDay()]} · ${ui.sseConnected ? 'Online' : 'Active'}`;
  if (z3Port) z3Port.textContent = `:${sys.port || 3000}`;
}

function updateZone2Feeds() {
  const bots = getBots();
  const queue = ui.serverState?.commandQueue || [];
  const activeRun = getActiveRun();

  const goalLabel = document.getElementById('z2ActiveGoalLabel');
  if (goalLabel) {
    const latest = queue[0];
    goalLabel.textContent = activeRun
      ? `${activeRun.status}: ${activeRun.goal}`
      : latest
        ? `${latest.type === 'broadcast' ? `All ${bots.length || 5}` : latest.botId}: ${latest.outputPreview || latest.prompt}`
        : 'Mesh ready';
  }
}

function updateZone4() {
  const bots = getBots();
  const runs = ui.serverState?.runs || [];
  const repos = ui.serverState?.repos || [];
  const queue = ui.serverState?.commandQueue || [];

  // Event log entries
  const logBadge = document.getElementById('z4LogBadge');
  const logList = document.getElementById('z4LogList');
  if (logBadge) logBadge.textContent = ui.logFilter.charAt(0).toUpperCase() + ui.logFilter.slice(1);
  document.querySelectorAll('.z4-page-dot').forEach((d) => {
    d.classList.toggle('is-active', d.dataset.logFilter === ui.logFilter);
  });

  const rows = [];
  if (ui.logFilter === 'all' || ui.logFilter === 'bots') {
    for (const b of getAllTrackedBots()) {
      for (const l of (b.logs || []).slice(0, 3)) {
        rows.push({ ts: l.ts, msg: `${b.name}: ${l.message}` });
      }
    }
  }
  if (ui.logFilter === 'all' || ui.logFilter === 'runs') {
    for (const r of runs.slice(0, 4)) {
      rows.push({ ts: r.updatedAt || r.createdAt, msg: `Run [${r.status}]: ${r.goal}` });
    }
    for (const q of queue.slice(0, 4)) {
      rows.push({ ts: q.ts, msg: `Cmd ${q.botId || 'ALL'}: ${q.prompt}` });
    }
  }
  if (ui.logFilter === 'repos') {
    for (const rp of repos) {
      rows.push({ ts: rp.lastSyncedAt || rp.clonedAt, msg: `Repo ${rp.name} (${rp.scan?.fileCount || 0} files)` });
    }
  }
  rows.sort((a, b) => new Date(b.ts || 0).getTime() - new Date(a.ts || 0).getTime());

  if (logList) {
    logList.innerHTML = rows.length
      ? rows
          .slice(0, 10)
          .map((r) => {
            const t = r.ts ? new Date(r.ts).toLocaleTimeString([], { hour12: false }) : '--:--:--';
            return `<div class="z4-log-row"><span class="z4-log-ts">${esc(t)}</span><span class="hud-ellipsis">${esc(r.msg)}</span></div>`;
          })
          .join('')
      : `<div class="z4-log-row"><span class="hud-ellipsis">No events recorded for filter</span></div>`;
  }

  // Radar blips & stats
  const statusColor = (st) => {
    if (st === 'rate_limited') return 'var(--hud-crimson)';
    if (st === 'running') return 'var(--hud-cyan)';
    if (st === 'standby' || st === 'error') return 'var(--hud-amber)';
    return 'var(--hud-emerald)';
  };
  const blipIds = {
    claude: 'radarBlipClaude',
    muse: 'radarBlipMuse',
    gpt: 'radarBlipGpt',
    grok: 'radarBlipGrok',
    gemini: 'radarBlipGemini',
  };
  for (const b of bots) {
    const blip = document.getElementById(blipIds[b.id]);
    if (blip) blip.setAttribute('fill', statusColor(b.status));
  }
  const readyCount = bots.filter((b) => b.status !== 'rate_limited' && b.status !== 'standby').length;
  const latList = bots.map((b) => b.lastLatencyMs || 0).filter((n) => n > 0);
  const avgLat = latList.length ? Math.round(latList.reduce((a, b) => a + b, 0) / latList.length) : 0;
  const anyLimited = bots.some((b) => b.status === 'rate_limited');

  const readyEl = document.getElementById('z4ReadyCount');
  const latEl = document.getElementById('z4AvgLatency');
  const guardEl = document.getElementById('z4RateGuard');
  if (readyEl) readyEl.textContent = `${readyCount}/${bots.length || 5} ready`;
  if (latEl) latEl.textContent = `Avg ${avgLat} ms`;
  if (guardEl) {
    guardEl.textContent = anyLimited ? 'Rate guard: 429 hold' : 'Rate guard: armed';
    guardEl.className = `z4-radar-line ${anyLimited ? 'z4-guard-warn' : 'z4-guard-ok'}`;
  }
}

function updateCoreSvg() {
  const activeRun = getActiveRun();
  const activeBot = getActiveInsightBot();
  const botId = activeBot?.id || ui.selectedBotId || 'claude';
  const botName = activeBot?.name || botId;
  const botStatus = activeBot?.status || 'online';

  const loadPct = Math.max(0, Math.min(100, Math.round(activeBot?.metrics?.loadPct || 0)));
  const tokensUsed = activeBot?.metrics?.tokensUsed || 0;
  const quotaLim = Math.max(1, activeBot?.metrics?.requestsLimit || 1000);
  const quotaRem = activeBot?.metrics?.requestsRemaining ?? quotaLim;
  const quotaPct = Math.round((quotaRem / quotaLim) * 100);
  const tokenBarPct = Math.min(100, Math.round((tokensUsed / 4000) * 100) + (tokensUsed > 0 ? 12 : 5));

  const setText = (id, val) => {
    const el = document.getElementById(id);
    if (el) el.textContent = val;
  };
  const setBar = (id, pct) => {
    const el = document.getElementById(id);
    if (el) el.setAttribute('width', String(Math.max(4, Math.min(76, Math.round((pct / 100) * 76)))));
  };

  setText('coreLoadLabel', `${botName} load`);
  setText('coreLoadValue', `${loadPct}%`);
  setBar('coreLoadBar', Math.max(5, loadPct));

  setText('coreTokenLabel', `${botName} tokens`);
  setText('coreTokenValue', formatShortTokens(tokensUsed));
  setBar('coreTokenBar', tokenBarPct);

  let centerMetric = `${loadPct}%`;
  let caption = `${botName} · ${botStatus}`;
  if (activeRun && activeRun.steps?.length) {
    const done = activeRun.steps.filter((s) => s.status === 'completed').length;
    centerMetric = `${Math.round((done / activeRun.steps.length) * 100)}%`;
    caption = activeRun.status === 'waiting_for_limit' ? `${botName} · 429 hold` : `${botName} · running`;
  } else if (activeBot?.status === 'rate_limited') {
    caption = `${botName} · 429 limit`;
  }

  setText('coreStatusCaption', caption);
  setText('corePrimaryMetric', centerMetric);
  setText('coreHostPill', `${formatShortTokens(tokensUsed)} tok · ${quotaPct}% quota`);

  const circ = 2 * Math.PI * 130;
  const quotaRing = document.getElementById('coreQuotaRing');
  if (quotaRing) {
    quotaRing.setAttribute('stroke-dashoffset', (circ * (1 - quotaPct / 100)).toFixed(1));
  }

  // Highlight wedge matching active/selected bot
  document.querySelectorAll('#coreWedgesGroup .core-wedge').forEach((w) => {
    const act = w.getAttribute('data-wedge-action') || '';
    w.classList.toggle('is-selected', act === `bot:${botId}`);
  });
}

function updateZone6() {
  const bots = getBots();
  const runs = ui.serverState?.runs || [];
  const repos = ui.serverState?.repos || [];
  const queue = ui.serverState?.commandQueue || [];
  const activeRun = getActiveRun();
  const selectedBot = getBot(ui.selectedBotId) || bots[0];

  // Top pipeline card
  const pipeStatus = document.getElementById('z6PipeStatus');
  const pipeTitle = document.getElementById('z6PipeTitle');
  const pipeSub = document.getElementById('z6PipeSub');
  if (activeRun) {
    if (pipeStatus) pipeStatus.textContent = activeRun.status;
    if (pipeTitle) pipeTitle.textContent = activeRun.goal;
    const step = activeRun.steps?.[activeRun.currentStepIndex];
    if (pipeSub) pipeSub.textContent = step ? step.plainEnglish : activeRun.mediatorSummary || 'Run active';
  } else if (selectedBot) {
    if (pipeStatus) pipeStatus.textContent = selectedBot.status;
    if (pipeTitle) pipeTitle.textContent = `${selectedBot.name} · ${selectedBot.model}`;
    if (pipeSub) {
      pipeSub.textContent = selectedBot.lastResponse || selectedBot.runtimeDetail || 'Ready for prompt';
    }
  }

  // Cooldown / 429 Banner & Ring
  const allBots = getAllTrackedBots();
  const limitedBots = allBots.filter((b) => b.status === 'rate_limited');
  const rateBanner = document.getElementById('z6RateBanner');
  const rateBannerText = document.getElementById('z6RateBannerText');
  const ringArc = document.getElementById('z6RingArc');
  const ringTimer = document.getElementById('z6RingTimer');
  const ringLabel = document.getElementById('z6RingLabel');

  const limitTargetIso =
    limitedBots.find((b) => b.rateLimitUntil)?.rateLimitUntil ||
    (activeRun?.status === 'waiting_for_limit' ? activeRun.rateLimit?.resumeAt : null);

  if (limitedBots.length > 0 || activeRun?.status === 'waiting_for_limit') {
    const msLeft = limitTargetIso ? Math.max(0, new Date(limitTargetIso).getTime() - Date.now()) : 0;
    const names = limitedBots.map((b) => b.name).join(', ') || activeRun?.rateLimit?.agentId || 'Bot';
    if (rateBanner) rateBanner.classList.remove('hidden');
    if (rateBannerText) {
      rateBannerText.textContent = `429 rate limit cooldown · ${names} (${formatMmSs(msLeft)})`;
    }
    if (ringArc) ringArc.setAttribute('stroke', 'var(--hud-crimson)');
    if (ringTimer) ringTimer.textContent = formatMmSs(msLeft);
    if (ringLabel) {
      ringLabel.textContent = '429 limit';
      ringLabel.setAttribute('fill', 'var(--hud-crimson)');
    }
  } else {
    if (rateBanner) rateBanner.classList.add('hidden');
    if (ringArc) ringArc.setAttribute('stroke', 'var(--hud-cyan)');
    const now = new Date();
    if (ringTimer) {
      ringTimer.textContent = `${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}`;
    }
    if (ringLabel) {
      ringLabel.textContent = 'Sync ok';
      ringLabel.setAttribute('fill', 'var(--hud-emerald)');
    }
  }

  // Static Bot Cards (including Gemini + Antigravity, updated in-place)
  for (const b of allBots) {
    const card = document.querySelector(`.bot-card[data-bot="${b.id}"]`);
    if (!card) continue;
    card.className = `bot-card is-${b.status}`;

    const pill = card.querySelector(`[data-bot-status="${b.id}"]`);
    if (pill) {
      pill.className = `bot-status-pill is-${b.status}`;
      if (b.status === 'rate_limited') {
        const secs = b.rateLimitUntil
          ? Math.max(0, Math.ceil((new Date(b.rateLimitUntil).getTime() - Date.now()) / 1000))
          : 0;
        pill.textContent = `429 ${secs}s`;
      } else {
        pill.textContent = b.status;
      }
    }

    const meta = card.querySelector(`[data-bot-meta="${b.id}"]`);
    if (meta) {
      if (b.id === 'antigravity' && b.sessionStats) {
        meta.textContent = `${b.model} · ${b.sessionStats.conversationsCount || 0} sess`;
      } else {
        meta.textContent = `${b.provider} · ${b.executionMode} · ${b.model}`;
      }
    }

    const tel = card.querySelector(`[data-bot-telemetry="${b.id}"]`);
    if (tel) {
      if (b.status === 'rate_limited') {
        tel.textContent = `Cooldown · 429 rate limit`;
      } else {
        const tok = formatShortTokens(b.metrics?.tokensUsed || 0);
        const req = b.metrics?.requestsTotal || 0;
        const load = b.metrics?.loadPct || 0;
        tel.textContent = `${tok} tok · ${req} req · ${load}% load`;
      }
    }

    const bar = card.querySelector(`[data-bot-bar="${b.id}"]`);
    if (bar) {
      const lim = Math.max(1, b.metrics?.requestsLimit || 1000);
      const remPct = Math.round(((b.metrics?.requestsRemaining ?? lim) / lim) * 100);
      bar.style.width = `${Math.max(4, remPct)}%`;
      bar.style.background =
        b.status === 'rate_limited'
          ? 'var(--hud-crimson)'
          : 'var(--hud-cyan)';
    }
  }

  // Dual Ring Gauges
  const totalTok = allBots.reduce((s, b) => s + (b.metrics?.tokensUsed || 0), 0);
  const totalReq = allBots.reduce((s, b) => s + (b.metrics?.requestsTotal || 0), 0);
  const avgRemPct = allBots.length
    ? Math.round(
        allBots.reduce((s, b) => {
          const lim = Math.max(1, b.metrics?.requestsLimit || 1000);
          return s + ((b.metrics?.requestsRemaining ?? lim) / lim) * 100;
        }, 0) / allBots.length
      )
    : 100;

  const tokValEl = document.getElementById('z6TokensVal');
  const qPctEl = document.getElementById('z6QuotaPctText');
  const reqTotEl = document.getElementById('z6ReqTotalText');
  const tokArc = document.getElementById('z6TokenArc');
  if (tokValEl) tokValEl.textContent = formatShortTokens(totalTok);
  if (qPctEl) qPctEl.textContent = `Quota ${avgRemPct}%`;
  if (reqTotEl) reqTotEl.textContent = `${totalReq} req`;
  if (tokArc) {
    const c = 2 * Math.PI * 28;
    tokArc.setAttribute('stroke-dashoffset', (c * (1 - avgRemPct / 100)).toFixed(1));
  }

  const cpVal = document.getElementById('z6CheckpointsVal');
  const runsText = document.getElementById('z6RunsText');
  const reposText = document.getElementById('z6ReposText');
  if (cpVal) cpVal.textContent = String(runs.length + queue.length);
  if (runsText) runsText.textContent = `Runs: ${runs.length}`;
  if (reposText) reposText.textContent = `Repos: ${repos.length} · Disk ok`;

  // Queue & Outputs list
  const qCountEl = document.getElementById('z6QueueCount');
  const qHost = document.getElementById('z6TaskQueue');
  const qItems = [];
  for (const q of queue.slice(0, 10)) {
    const tag = q.type === 'broadcast' ? `ALL${bots.length || 5}` : (q.botId || 'bot').toUpperCase();
    const msg = q.outputPreview || q.error || q.prompt;
    qItems.push({ tag, msg, status: q.status || 'completed' });
  }
  if (activeRun && Array.isArray(activeRun.steps)) {
    for (const st of activeRun.steps) {
      qItems.push({
        tag: (st.botId || st.assignedAgentId || 'step').toUpperCase(),
        msg: `${st.title} (${st.status})`,
        status: st.status,
      });
    }
  }

  if (qCountEl) qCountEl.textContent = `${qItems.length} items`;
  if (qHost) {
    qHost.innerHTML = qItems.length
      ? qItems
          .slice(0, 12)
          .map(
            (it) => `
          <div class="z6-queue-item is-${esc(it.status)}">
            <span class="z6-q-tag">${esc(it.tag)}</span>
            <span class="hud-ellipsis">${esc(it.msg)}</span>
          </div>`
          )
          .join('')
      : `<div class="z6-queue-item"><span class="z6-q-tag">IDLE</span><span class="hud-ellipsis">Dispatch a prompt or start a build</span></div>`;
  }
}

function updateZone7Ticks() {
  const sys = ui.serverState?.system || {};
  const bots = getBots();

  const clockEl = document.getElementById('z7Clock');
  const uptimeEl = document.getElementById('z7Uptime');
  const hostSub = document.getElementById('z7HostSub');
  if (clockEl) {
    clockEl.textContent = new Date().toLocaleTimeString([], { hour12: false });
  }
  if (uptimeEl) {
    uptimeEl.textContent = formatHms(sys.uptimeSec || 0);
  }
  if (hostSub) {
    hostSub.textContent = `shadow · ${sys.host || '127.0.0.1'}:${sys.port || 3000}`;
  }

  // Toggle Pause all / Resume all label
  const pauseBtn = document.getElementById('z7PauseAllBtn');
  if (pauseBtn) {
    const allPaused = bots.length > 0 && bots.every((b) => b.status === 'standby');
    pauseBtn.textContent = allPaused ? 'Resume all' : 'Pause all';
  }
}

function getCapabilities() {
  return ui.serverState?.capabilities || {};
}

function applyCustomization() {
  const caps = getCapabilities();
  const cust = caps.customization || {};
  const voice = caps.voice || {};

  // Accent theme CSS variables
  const pal = ACCENT_PALETTES[cust.accentTheme] || ACCENT_PALETTES.stark;
  document.documentElement.style.setProperty('--hud-bg', pal.bg || '#07080d');
  document.documentElement.style.setProperty('--hud-surface-rgb', pal.surfaceRgb || '17, 20, 28');
  document.documentElement.style.setProperty('--hud-text', pal.text || '#eef0f5');
  document.documentElement.style.setProperty('--hud-muted', pal.muted || '#7a8296');
  document.documentElement.style.setProperty('--hud-cyan', pal.primary);
  document.documentElement.style.setProperty('--hud-cyan-soft', pal.soft);
  document.documentElement.style.setProperty('--hud-cyan-faint', pal.faint);
  document.documentElement.style.setProperty('--hud-accent-rgb', pal.rgb);
  document.documentElement.style.setProperty('--hud-emerald', pal.secondary);
  document.documentElement.style.setProperty('--hud-secondary-rgb', pal.secondaryRgb);

  // Operator name in Zone 3
  const opEl = document.getElementById('z3OperatorName');
  if (opEl) opEl.textContent = (cust.operatorName || 'SHADOW').toUpperCase();

  // Voice mode chip in composer
  const voiceModeBtn = document.getElementById('cmdVoiceModeBtn');
  if (voiceModeBtn) {
    voiceModeBtn.textContent = voice.activeEngine === 'openai-live' ? 'OpenAI Live' : 'Local mic';
  }

  // Obsidian attachment chip in composer
  const obsChip = document.getElementById('cmdObsidianChip');
  const obsChipText = document.getElementById('cmdObsidianChipText');
  if (obsChip && obsChipText) {
    if (ui.attachedObsidianNote) {
      obsChip.classList.remove('hidden');
      obsChipText.textContent = ui.attachedObsidianNote.name || ui.attachedObsidianNote.path;
    } else {
      obsChip.classList.add('hidden');
    }
  }

  if (!ui.initialPrefsApplied && ui.serverState) {
    ui.initialPrefsApplied = true;
    const sel = document.getElementById('cmdTargetSelect');
    if (sel && cust.defaultTarget) {
      const optExists = Array.from(sel.options).some((o) => o.value === cust.defaultTarget);
      if (optExists) sel.value = cust.defaultTarget;
    }
    if (cust.autoHideSidePanels) {
      ui.leftPanelOpen = false;
      ui.rightPanelOpen = false;
      syncSidePanels();
    }
  }
}

function renderAllZones() {
  if (!ui.serverState) return;
  applyCustomization();
  updateZone1And3();
  updateZone2Feeds();
  updateZone4();
  updateCoreSvg();
  updateZone6();
  updateZone7Ticks();
  if (ui.inspectorBotId) {
    refreshInspectorLiveSections();
  }
  if (!document.getElementById('repoModalOverlay')?.classList.contains('hidden')) {
    renderRepoList();
  }
  if (!document.getElementById('capabilitiesOverlay')?.classList.contains('hidden')) {
    refreshCapabilitiesLiveStats();
  }
  ojStudio.updateHeaderBadge(ui.serverState?.openjarvis);
}

/* ============================================================================
   INSPECTOR DRAWER (ALL SECTIONS IMMEDIATELY VISIBLE ON OPEN)
   ============================================================================ */
function renderInspectorStatusHtml(bot) {
  const m = bot.metrics || {};
  const isPaused = bot.status === 'standby';
  const ss = bot.sessionStats
    ? `<div style="font-family:var(--hud-font-mono);font-size:10px;color:var(--hud-cyan);">
         Sessions: <strong>${bot.sessionStats.conversationsCount || 0}</strong> ·
         Artifacts: <strong>${bot.sessionStats.artifactsCount || 0}</strong> ·
         App: <strong>${bot.sessionStats.appDetected ? 'Detected' : 'N/A'}</strong> ·
         IDE: <strong>${bot.sessionStats.ideDetected ? 'Detected' : 'N/A'}</strong>
       </div>`
    : '';
  return `
    <div class="insp-sec-head">
      <span class="hud-kicker">RUNTIME STATUS &amp; TELEMETRY</span>
      <span class="bot-status-pill is-${esc(bot.status)}">${esc(bot.status)}</span>
    </div>
    <div style="font-family:var(--hud-font-mono);font-size:10px;color:var(--hud-muted);">
      Runtime: <strong style="color:var(--hud-text);">${esc(bot.runtimeDetail || bot.executionMode)}</strong> ·
      Latency: <strong style="color:var(--hud-text);">${bot.lastLatencyMs || 0}ms</strong>
    </div>
    <div style="font-family:var(--hud-font-mono);font-size:10px;">
      Load: <strong>${m.loadPct || 0}%</strong> ·
      Quota: <strong>${m.requestsRemaining ?? 0}/${m.requestsLimit ?? 0}</strong> req ·
      Tokens: <strong>${(m.tokensUsed || 0).toLocaleString()}</strong> ·
      Requests: <strong>${m.requestsTotal || 0}</strong>
    </div>
    ${ss}
    <div class="insp-actions-row">
      <button type="button" class="hud-mini-btn" data-insp-action="probe">Probe</button>
      <button type="button" class="hud-mini-btn" data-insp-action="${isPaused ? 'resume' : 'pause'}">${isPaused ? 'Resume' : 'Pause'}</button>
      <button type="button" class="hud-mini-btn hud-btn-amber" data-insp-action="simulate-limit">Simulate 429</button>
      <button type="button" class="hud-mini-btn" data-insp-action="reset-quota">Reset Quota</button>
      <button type="button" class="hud-mini-btn" data-insp-action="clear-logs">Clear Logs</button>
    </div>
  `;
}

function renderInspectorMcpHtml(bot) {
  const list = bot.mcpServers || [];
  return list.length
    ? list
        .map(
          (m) => `
      <div class="insp-item-card">
        <div class="insp-item-top">
          <div>
            <strong>${esc(m.name)}</strong>
            <div style="font-family:var(--hud-font-mono);font-size:9px;color:var(--hud-muted);">
              ${esc(m.transport)} · ${esc(m.endpoint)}
            </div>
          </div>
          <button type="button" class="hud-mini-btn" data-toggle-mcp="${esc(m.id)}">
            ${m.status === 'connected' ? 'Connected' : 'Standby'}
          </button>
        </div>
        <div class="insp-tag-row">${(m.tools || []).map((t) => `<span class="insp-tag">${esc(t)}</span>`).join('')}</div>
      </div>`
        )
        .join('')
    : `<div style="font-family:var(--hud-font-mono);font-size:10px;color:var(--hud-muted);">No MCP servers attached.</div>`;
}

function renderInspectorSkillsHtml(bot) {
  const list = bot.skills || [];
  return list.length
    ? list
        .map(
          (sk) => `
      <div class="insp-item-card">
        <div class="insp-item-top">
          <div>
            <strong>${esc(sk.name)}</strong>
            <div style="font-family:var(--hud-font-mono);font-size:9px;color:var(--hud-muted);">${esc(sk.source || 'shadow')}</div>
          </div>
          <button type="button" class="hud-mini-btn" data-toggle-skill="${esc(sk.id)}">${sk.enabled ? 'Enabled' : 'Disabled'}</button>
        </div>
        ${sk.description ? `<div style="font-size:10px;color:var(--hud-muted);">${esc(sk.description)}</div>` : ''}
        ${sk.content ? `<div class="insp-code-box">${esc(sk.content)}</div>` : ''}
      </div>`
        )
        .join('')
    : `<div style="font-family:var(--hud-font-mono);font-size:10px;color:var(--hud-muted);">No skills attached.</div>`;
}

function renderInspectorPluginsHtml(bot) {
  const list = bot.plugins || [];
  return list.length
    ? list
        .map(
          (p) => `
      <div class="insp-item-card">
        <div class="insp-item-top">
          <div>
            <strong>${esc(p.name)}</strong>
            <div style="font-family:var(--hud-font-mono);font-size:9px;color:var(--hud-muted);">v${esc(p.version)} · ${esc(p.provider)}</div>
          </div>
          <button type="button" class="hud-mini-btn" data-toggle-plugin="${esc(p.id)}">${p.status === 'enabled' ? 'Enabled' : 'Disabled'}</button>
        </div>
        <div class="insp-tag-row">${(p.capabilities || []).map((c) => `<span class="insp-tag">${esc(c)}</span>`).join('')}</div>
      </div>`
        )
        .join('')
    : `<div style="font-family:var(--hud-font-mono);font-size:10px;color:var(--hud-muted);">No plugins registered.</div>`;
}

function renderInspectorLogsHtml(bot) {
  const logs = bot.logs || [];
  if (!logs.length) return 'No activity logs recorded.';
  return logs
    .map((l) => `[${new Date(l.ts).toLocaleTimeString([], { hour12: false })}] [${(l.level || 'info').toUpperCase()}] ${l.message}`)
    .join('\n');
}

function openBotInspector(botId, jumpSectionId = null) {
  const bot = getBot(botId);
  if (!bot) return;
  ui.inspectorBotId = bot.id;
  ui.selectedBotId = bot.id;

  const overlay = document.getElementById('inspectorOverlay');
  const nameEl = document.getElementById('drawerBotName');
  const provEl = document.getElementById('drawerBotProvider');
  const bodyEl = document.getElementById('drawerBody');

  if (nameEl) nameEl.textContent = bot.name;
  if (provEl) provEl.textContent = `${bot.provider} · ${bot.role}`;

  const cfg = bot.config || {};
  const maskedText = cfg.hasApiKey && cfg.maskedKey ? `Stored: ${cfg.maskedKey}` : 'No key stored';

  bodyEl.innerHTML = `
    <section id="inspStatusSection" class="insp-section">
      ${renderInspectorStatusHtml(bot)}
    </section>

    <section id="inspConfigSection" class="insp-section">
      <div class="insp-sec-head">
        <span class="hud-kicker">MODEL, ENDPOINT &amp; API KEY CONFIG</span>
        <span id="inspMaskedKeyBadge" class="insp-key-badge">${esc(maskedText)}</span>
      </div>
      <form id="inspectorConfigForm" style="display:flex;flex-direction:column;gap:8px;">
        <div class="insp-grid-2">
          <div class="insp-field">
            <label for="inspModelInput">Model</label>
            <input id="inspModelInput" name="model" type="text" class="hud-input" value="${esc(bot.model)}" placeholder="Model ID" />
          </div>
          <div class="insp-field">
            <label for="inspModeSelect">Execution Mode</label>
            <select id="inspModeSelect" name="executionMode" class="hud-select">
              <option value="auto" ${bot.executionMode === 'auto' ? 'selected' : ''}>auto</option>
              <option value="live-api" ${bot.executionMode === 'live-api' ? 'selected' : ''}>live-api</option>
              <option value="live-cli" ${bot.executionMode === 'live-cli' ? 'selected' : ''}>live-cli</option>
              <option value="local-app" ${bot.executionMode === 'local-app' ? 'selected' : ''}>local-app</option>
              <option value="standby" ${bot.executionMode === 'standby' ? 'selected' : ''}>standby</option>
            </select>
          </div>
        </div>
        <div class="insp-field">
          <label for="inspEndpointInput">Endpoint</label>
          <input id="inspEndpointInput" name="endpoint" type="text" class="hud-input" value="${esc(bot.endpoint || '')}" placeholder="https://api.example.com/v1" />
        </div>
        <div class="insp-grid-2">
          <div class="insp-field">
            <label for="inspTempInput">Temperature (0–2)</label>
            <input id="inspTempInput" name="temperature" type="number" step="any" min="0" max="2" required class="hud-input" value="${esc(cfg.temperature ?? 0.4)}" />
          </div>
          <div class="insp-field">
            <label for="inspMaxTokensInput">Max Tokens</label>
            <input id="inspMaxTokensInput" name="maxTokens" type="number" step="1" min="1" required class="hud-input" value="${esc(cfg.maxTokens ?? 2048)}" />
          </div>
        </div>
        <div class="insp-field">
          <label for="inspSysInput">System Instructions</label>
          <textarea id="inspSysInput" name="systemInstructions" class="hud-textarea" placeholder="System instructions...">${esc(cfg.systemInstructions ?? bot.systemInstructions ?? '')}</textarea>
        </div>
        <div class="insp-field">
          <label for="inspApiKeyInput">API Key (leave blank to preserve stored key)</label>
          <div class="insp-key-row">
            <input id="inspApiKeyInput" name="apiKey" type="password" autocomplete="new-password" class="hud-input" value="" placeholder="${cfg.hasApiKey ? `Stored (${esc(cfg.maskedKey)}) — enter new to replace` : 'Enter API key...'}" />
            <button id="inspClearKeyBtn" type="button" class="hud-mini-btn hud-btn-crimson">Clear Key</button>
          </div>
        </div>
        <div class="insp-actions-row">
          <button id="inspSaveConfigBtn" type="submit" class="hud-btn hud-btn-cyan">Save Config</button>
        </div>
      </form>
    </section>

    <section id="inspPromptSection" class="insp-section">
      <div class="insp-sec-head">
        <span class="hud-kicker">DIRECT BOT PROMPT CONSOLE</span>
      </div>
      <form id="inspPromptForm" style="display:flex;gap:6px;">
        <input id="inspPromptInput" name="prompt" type="text" class="hud-input" placeholder="Send prompt to ${esc(bot.name)}..." />
        <button type="submit" class="hud-btn hud-btn-emerald">Send Prompt</button>
      </form>
      <div id="inspResponseBox" class="insp-code-box">${esc(bot.lastResponse || 'No response output yet.')}</div>
    </section>

    <section id="inspMcpSection" class="insp-section">
      <div class="insp-sec-head">
        <span id="inspMcpHeading" class="hud-kicker">MCP SERVERS (${(bot.mcpServers || []).length})</span>
      </div>
      <div id="inspMcpList" style="display:flex;flex-direction:column;gap:6px;">
        ${renderInspectorMcpHtml(bot)}
      </div>
      <form id="addMcpForm" style="display:flex;flex-direction:column;gap:6px;margin-top:4px;">
        <div class="insp-grid-2">
          <input name="name" type="text" class="hud-input" placeholder="MCP server name" required />
          <select name="transport" class="hud-select">
            <option value="stdio">stdio</option>
            <option value="sse">sse</option>
            <option value="http">http</option>
          </select>
        </div>
        <input name="endpoint" type="text" class="hud-input" placeholder="Command or URL endpoint" required />
        <div style="display:flex;gap:6px;">
          <input name="tools" type="text" class="hud-input" placeholder="Tools (comma-separated)" />
          <button type="submit" class="hud-btn hud-btn-cyan">Add MCP</button>
        </div>
      </form>
    </section>

    <section id="inspSkillsSection" class="insp-section">
      <div class="insp-sec-head">
        <span id="inspSkillsHeading" class="hud-kicker">SKILLS (${(bot.skills || []).length})</span>
      </div>
      <div id="inspSkillsList" style="display:flex;flex-direction:column;gap:6px;">
        ${renderInspectorSkillsHtml(bot)}
      </div>
      <form id="addSkillForm" style="display:flex;flex-direction:column;gap:6px;margin-top:4px;">
        <div class="insp-grid-2">
          <input name="name" type="text" class="hud-input" placeholder="Skill name" required />
          <input name="description" type="text" class="hud-input" placeholder="Short description" />
        </div>
        <textarea name="content" class="hud-textarea" style="min-height:48px;" placeholder="Skill instructions..."></textarea>
        <div>
          <button type="submit" class="hud-btn hud-btn-cyan">Attach Skill</button>
        </div>
      </form>
    </section>

    <section id="inspPluginsSection" class="insp-section">
      <div class="insp-sec-head">
        <span id="inspPluginsHeading" class="hud-kicker">PLUGINS (${(bot.plugins || []).length})</span>
      </div>
      <div id="inspPluginsList" style="display:flex;flex-direction:column;gap:6px;">
        ${renderInspectorPluginsHtml(bot)}
      </div>
    </section>

    <section id="inspLogsSection" class="insp-section">
      <div class="insp-sec-head">
        <span class="hud-kicker">BOT ACTIVITY LOGS</span>
      </div>
      <div id="inspLogsList" class="insp-code-box">${esc(renderInspectorLogsHtml(bot))}</div>
    </section>
  `;

  overlay.classList.remove('hidden');
  overlay.setAttribute('aria-hidden', 'false');

  if (jumpSectionId) {
    const target = document.getElementById(jumpSectionId);
    if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
}

function refreshInspectorLiveSections() {
  if (!ui.inspectorBotId) return;
  const bot = getBot(ui.inspectorBotId);
  if (!bot) return;

  const statusSec = document.getElementById('inspStatusSection');
  if (statusSec) statusSec.innerHTML = renderInspectorStatusHtml(bot);

  const badge = document.getElementById('inspMaskedKeyBadge');
  const cfg = bot.config || {};
  if (badge) {
    badge.textContent = cfg.hasApiKey && cfg.maskedKey ? `Stored: ${cfg.maskedKey}` : 'No key stored';
  }
  const keyInput = document.getElementById('inspApiKeyInput');
  if (keyInput && document.activeElement !== keyInput) {
    keyInput.placeholder = cfg.hasApiKey
      ? `Stored (${cfg.maskedKey}) — enter new to replace`
      : 'Enter API key...';
  }

  const respBox = document.getElementById('inspResponseBox');
  if (respBox) respBox.textContent = bot.lastResponse || 'No response output yet.';

  const mcpHeading = document.getElementById('inspMcpHeading');
  if (mcpHeading) mcpHeading.textContent = `MCP SERVERS (${(bot.mcpServers || []).length})`;
  const mcpList = document.getElementById('inspMcpList');
  if (mcpList) mcpList.innerHTML = renderInspectorMcpHtml(bot);

  const skillsHeading = document.getElementById('inspSkillsHeading');
  if (skillsHeading) skillsHeading.textContent = `SKILLS (${(bot.skills || []).length})`;
  const skillsList = document.getElementById('inspSkillsList');
  if (skillsList) skillsList.innerHTML = renderInspectorSkillsHtml(bot);

  const pluginsHeading = document.getElementById('inspPluginsHeading');
  if (pluginsHeading) pluginsHeading.textContent = `PLUGINS (${(bot.plugins || []).length})`;
  const pluginsList = document.getElementById('inspPluginsList');
  if (pluginsList) pluginsList.innerHTML = renderInspectorPluginsHtml(bot);

  const logsList = document.getElementById('inspLogsList');
  if (logsList) logsList.textContent = renderInspectorLogsHtml(bot);
}

function closeInspector() {
  ui.inspectorBotId = null;
  const overlay = document.getElementById('inspectorOverlay');
  if (overlay) {
    overlay.classList.add('hidden');
    overlay.setAttribute('aria-hidden', 'true');
  }
}

/* ============================================================================
   REPO MODAL
   ============================================================================ */
function renderRepoList() {
  const container = document.getElementById('repoListContainer');
  if (!container) return;
  const repos = ui.serverState?.repos || [];
  container.innerHTML = repos.length
    ? repos
        .map(
          (r) => `
      <div class="insp-item-card">
        <div class="insp-item-top">
          <div>
            <strong>${esc(r.name)}</strong>
            <div style="font-family:var(--hud-font-mono);font-size:9px;color:var(--hud-muted);">
              Branch: ${esc(r.scan?.branch || 'main')} · ${r.scan?.fileCount ?? 0} files · ${esc(r.status)}
            </div>
          </div>
          <div class="insp-actions-row">
            <button type="button" class="hud-mini-btn" data-repo-files="${esc(r.id)}">Files</button>
            <button type="button" class="hud-mini-btn" data-repo-pull="${esc(r.id)}">Pull</button>
            <button type="button" class="hud-mini-btn hud-btn-crimson" data-repo-delete="${esc(r.id)}">Delete</button>
          </div>
        </div>
        <div class="insp-tag-row">
          ${(r.scan?.languages || []).map((l) => `<span class="insp-tag">${esc(l)}</span>`).join('')}
          ${(r.scan?.agentDocs || []).map((d) => `<span class="insp-tag">${esc(d)}</span>`).join('')}
          ${r.scan?.mcpConfig ? `<span class="insp-tag">.mcp.json</span>` : ''}
        </div>
      </div>`
        )
        .join('')
    : `<div style="font-family:var(--hud-font-mono);font-size:10px;color:var(--hud-muted);">No repositories cloned yet. Enter owner/repo or https://github.com/owner/repo above.</div>`;
}

function openRepoModal() {
  const overlay = document.getElementById('repoModalOverlay');
  const filesBox = document.getElementById('repoFilesContainer');
  if (filesBox) filesBox.classList.add('hidden');
  renderRepoList();
  if (overlay) {
    overlay.classList.remove('hidden');
    overlay.setAttribute('aria-hidden', 'false');
  }
}

function closeRepoModal() {
  const overlay = document.getElementById('repoModalOverlay');
  if (overlay) {
    overlay.classList.add('hidden');
    overlay.setAttribute('aria-hidden', 'true');
  }
}

/* ============================================================================
   CAPABILITIES, ROUTER (J), CORTEX/ASMOSS, VOICE & OBSIDIAN STUDIO
   ============================================================================ */
function openCapabilitiesDrawer(tab = null) {
  if (tab) ui.capTab = tab;
  const overlay = document.getElementById('capabilitiesOverlay');
  if (!overlay) return;
  document.querySelectorAll('#capTabs .drawer-jump-btn').forEach((btn) => {
    btn.classList.toggle('is-active', btn.dataset.capTab === ui.capTab);
  });
  renderCapabilitiesBody();
  overlay.classList.remove('hidden');
  overlay.setAttribute('aria-hidden', 'false');
  if (ui.capTab === 'obsidian') {
    refreshObsidianNotes();
  }
}

function closeCapabilitiesDrawer() {
  const overlay = document.getElementById('capabilitiesOverlay');
  if (overlay) {
    overlay.classList.add('hidden');
    overlay.setAttribute('aria-hidden', 'true');
  }
}

function refreshCapabilitiesLiveStats() {
  const statsBox = document.getElementById('capRouterLiveStats');
  if (!statsBox) return;
  const stats = getCapabilities().router?.stats || {};
  const hist = Array.isArray(stats.history) ? stats.history : [];
  statsBox.innerHTML = `
    <div class="cap-stat-grid">
      <div class="cap-stat-card"><span class="cap-stat-val">${stats.totalRouted || 0}</span><span class="cap-stat-lbl">TOTAL ROUTED</span></div>
      <div class="cap-stat-card"><span class="cap-stat-val">${stats.localRouted || 0}</span><span class="cap-stat-lbl">LOCAL ASMOSS</span></div>
      <div class="cap-stat-card"><span class="cap-stat-val">${formatShortTokens(stats.tokensSavedLocally || 0)}</span><span class="cap-stat-lbl">TOKENS SAVED</span></div>
      <div class="cap-stat-card"><span class="cap-stat-val">\$${Number(stats.estimatedUsdSaved || 0).toFixed(3)}</span><span class="cap-stat-lbl">EST. SAVED</span></div>
    </div>
    <div class="insp-code-box" style="margin-top:6px;">${
      hist.length
        ? hist
            .slice(0, 6)
            .map((h) => `[${(h.target || '').toUpperCase()} · ${h.transport || h.backend}] ${h.reason} — "${h.promptPreview || ''}"`)
            .join('\n')
        : 'No J-routed dispatches yet. Select "J · Auto Router" in the bottom composer.'
    }</div>
  `;
}

async function refreshObsidianNotes() {
  const host = document.getElementById('capObsidianNotesList');
  try {
    const res = await api(`/api/obsidian/notes?q=${encodeURIComponent(ui.obsidianQuery || '')}`);
    ui.obsidianNotes = res.notes || [];
    if (host) renderObsidianNotesList(res);
  } catch (err) {
    if (host) host.innerHTML = `<div class="insp-code-box">${esc(err.message)}</div>`;
  }
}

function renderObsidianNotesList(scanRes = null) {
  const host = document.getElementById('capObsidianNotesList');
  if (!host) return;
  if (scanRes && !scanRes.exists) {
    host.innerHTML = `<div class="insp-code-box">Vault directory not found yet (${esc(scanRes.vaultPath || 'unset')}). Save a note or update Vault Path above to initialize it.</div>`;
    return;
  }
  const list = ui.obsidianNotes || [];
  host.innerHTML = list.length
    ? list
        .slice(0, 20)
        .map(
          (n) => `
      <div class="insp-item-card">
        <div class="insp-item-top">
          <div style="min-width:0;">
            <strong class="hud-ellipsis">${esc(n.name)}</strong>
            <div style="font-family:var(--hud-font-mono);font-size:9px;color:var(--hud-muted);" class="hud-ellipsis">${esc(n.path)}</div>
          </div>
          <div class="insp-actions-row">
            <button type="button" class="hud-mini-btn" data-obs-read="${esc(n.path)}">Read</button>
            <button type="button" class="hud-mini-btn hud-mini-btn-accent" data-obs-attach="${esc(n.path)}" data-obs-name="${esc(n.name)}">Attach</button>
          </div>
        </div>
        ${n.preview ? `<div style="font-size:10px;color:var(--hud-muted);" class="hud-ellipsis">${esc(n.preview)}</div>` : ''}
      </div>`
        )
        .join('')
    : `<div class="insp-code-box">No markdown notes found in vault.</div>`;
}

function renderCapabilitiesBody() {
  const body = document.getElementById('capabilitiesBody');
  if (!body) return;
  const caps = getCapabilities();
  const rt = ui.serverState?.runtimeInfo || {};
  const b = caps.backends || {};
  const cc = b.claudeCode || {};
  const cx = b.cortex || {};
  const lm = caps.localModel || {};
  const r = caps.router || {};
  const v = caps.voice || {};
  const vLoc = v.local || {};
  const vOai = v.openaiLive || {};
  const obs = caps.obsidian || {};
  const cust = caps.customization || {};

  if (ui.capTab === 'backends') {
    body.innerHTML = `
      <form id="capBackendsForm" style="display:flex;flex-direction:column;gap:10px;">
        <section class="insp-section">
          <div class="insp-sec-head">
            <span class="hud-kicker">PRIMARY BACKEND · CLAUDE CODE</span>
            <span class="insp-key-badge">${rt.claudeCliPath ? 'CLI DETECTED' : 'ADAPTER'}</span>
          </div>
          <label class="cap-toggle-row">
            <span>Enable Claude Code Primary Backend</span>
            <input type="checkbox" name="ccEnabled" ${cc.enabled !== false ? 'checked' : ''} />
          </label>
          <label class="cap-toggle-row">
            <span>Prefer Local Claude Code CLI</span>
            <input type="checkbox" name="ccPreferCli" ${cc.preferCli !== false ? 'checked' : ''} />
          </label>
          <div class="insp-grid-2">
            <div class="insp-field">
              <label>Claude Code Model</label>
              <input name="ccModel" type="text" class="hud-input" value="${esc(cc.model || 'claude-sonnet-4-20250514')}" />
            </div>
            <div class="insp-field">
              <label>Permission Mode</label>
              <select name="ccPermissionMode" class="hud-select">
                <option value="default" ${cc.permissionMode === 'default' ? 'selected' : ''}>default</option>
                <option value="plan" ${cc.permissionMode === 'plan' ? 'selected' : ''}>plan</option>
                <option value="acceptEdits" ${cc.permissionMode === 'acceptEdits' ? 'selected' : ''}>acceptEdits</option>
              </select>
            </div>
          </div>
        </section>

        <section class="insp-section">
          <div class="insp-sec-head">
            <span class="hud-kicker">SECONDARY BACKEND · CORTEX</span>
            <span class="insp-key-badge">${rt.cortexOnline ? 'CORTEX LIVE' : rt.ollamaOnline ? 'OLLAMA BRIDGE' : 'STANDBY'}</span>
          </div>
          <label class="cap-toggle-row">
            <span>Enable Cortex Secondary Backend</span>
            <input type="checkbox" name="cxEnabled" ${cx.enabled !== false ? 'checked' : ''} />
          </label>
          <label class="cap-toggle-row">
            <span>Fallback to Ollama if Cortex Daemon Stopped</span>
            <input type="checkbox" name="cxFallbackOllama" ${cx.fallbackToOllama !== false ? 'checked' : ''} />
          </label>
          <div class="insp-field">
            <label>Cortex HTTP Endpoint (OpenAI-Compatible)</label>
            <input name="cxEndpoint" type="text" class="hud-input" value="${esc(cx.endpoint || 'http://127.0.0.1:39281/v1/chat/completions')}" />
          </div>
          <div class="insp-grid-2">
            <div class="insp-field">
              <label>Cortex Default Model</label>
              <input name="cxModel" type="text" class="hud-input" value="${esc(cx.model || 'asmoss')}" />
            </div>
            <div class="insp-field">
              <label>Cortex API Key (${cx.hasApiKey ? `Stored: ${esc(cx.maskedKey)}` : 'Optional'})</label>
              <input name="cortexApiKey" type="password" autocomplete="new-password" class="hud-input" placeholder="${cx.hasApiKey ? 'Stored — enter new to replace' : 'Optional bearer key...'}" />
            </div>
          </div>
        </section>

        <section class="insp-section">
          <div class="insp-sec-head">
            <span class="hud-kicker">LOCAL HIGH-PERF COST-SAVER · ASMOSS</span>
            <span class="insp-key-badge">${rt.asmossAvailable ? 'ASMOSS DETECTED' : 'LOCAL MODEL'}</span>
          </div>
          <div class="insp-grid-2">
            <div class="insp-field">
              <label>ASMOSS Model ID</label>
              <input name="lmModelId" type="text" class="hud-input" value="${esc(lm.modelId || 'asmoss')}" />
            </div>
            <div class="insp-field">
              <label>Local Provider</label>
              <select name="lmProvider" class="hud-select">
                <option value="cortex" ${lm.provider === 'cortex' ? 'selected' : ''}>Cortex (Secondary Backend)</option>
                <option value="ollama" ${lm.provider === 'ollama' ? 'selected' : ''}>Ollama Local</option>
                <option value="auto" ${lm.provider === 'auto' ? 'selected' : ''}>Auto (Cortex -> Ollama)</option>
              </select>
            </div>
          </div>
          <div class="insp-grid-2">
            <div class="insp-field">
              <label>Temperature (0–2)</label>
              <input name="lmTemperature" type="number" step="0.05" min="0" max="2" class="hud-input" value="${esc(lm.temperature ?? 0.2)}" />
            </div>
            <div class="insp-field">
              <label>Max Tokens</label>
              <input name="lmMaxTokens" type="number" step="64" min="128" class="hud-input" value="${esc(lm.maxTokens ?? 4096)}" />
            </div>
          </div>
          <div class="insp-field">
            <label>ASMOSS System Instructions</label>
            <textarea name="lmSystem" class="hud-textarea" style="min-height:52px;">${esc(lm.systemInstructions || '')}</textarea>
          </div>
        <section class="insp-section">
          <div class="insp-sec-head">
            <span class="hud-kicker">OPENJARVIS ON-DEVICE INTELLIGENCE CORE</span>
            <span class="insp-key-badge">${rt.openjarvisOnline ? 'OPENJARVIS LIVE' : 'STANDBY'}</span>
          </div>
          <label class="cap-toggle-row">
            <span>Enable OpenJarvis Integration</span>
            <input type="checkbox" name="ojEnabled" ${caps.openjarvis?.enabled !== false ? 'checked' : ''} />
          </label>
          <label class="cap-toggle-row">
            <span>Auto-Start OpenJarvis Daemon on SHADOW Boot</span>
            <input type="checkbox" name="ojAutoStart" ${caps.openjarvis?.autoStartDaemon !== false ? 'checked' : ''} />
          </label>
          <label class="cap-toggle-row">
            <span>Use OpenJarvis Memory &amp; Neural Speech (STT/TTS)</span>
            <input type="checkbox" name="ojUseSpeech" ${caps.openjarvis?.useForSpeech !== false ? 'checked' : ''} />
          </label>
          <div class="insp-grid-2">
            <div class="insp-field">
              <label>OpenJarvis Server URL</label>
              <input name="ojEndpoint" type="text" class="hud-input" value="${esc(caps.openjarvis?.endpoint || 'http://127.0.0.1:8000')}" />
            </div>
            <div class="insp-field">
              <label>Default OpenJarvis Agent</label>
              <select name="ojDefaultAgent" class="hud-select">
                <option value="simple" ${caps.openjarvis?.defaultAgent === 'simple' ? 'selected' : ''}>simple</option>
                <option value="react" ${caps.openjarvis?.defaultAgent === 'react' ? 'selected' : ''}>react (tools)</option>
                <option value="orchestrator" ${caps.openjarvis?.defaultAgent === 'orchestrator' ? 'selected' : ''}>orchestrator</option>
                <option value="deep_research" ${caps.openjarvis?.defaultAgent === 'deep_research' ? 'selected' : ''}>deep_research</option>
              </select>
            </div>
          </div>
          <div class="insp-actions-row">
            <button type="submit" class="hud-btn hud-btn-cyan">Save Backends &amp; ASMOSS</button>
            <button id="capTestAsmossBtn" type="button" class="hud-btn hud-btn-emerald">Test ASMOSS Local</button>
            <button id="capOpenOjStudioBtn" type="button" class="hud-btn hud-btn-amber">Open OpenJarvis Studio</button>
          </div>
        </section>
      </form>
    `;
  } else if (ui.capTab === 'router') {
    body.innerHTML = `
      <form id="capRouterForm" style="display:flex;flex-direction:column;gap:10px;">
        <section class="insp-section">
          <div class="insp-sec-head">
            <span class="hud-kicker">J · INTELLIGENT MODEL ROUTER</span>
            <span class="insp-key-badge">${esc((r.policy || 'cost-saver').toUpperCase())}</span>
          </div>
          <label class="cap-toggle-row">
            <span>Enable J Model Routing</span>
            <input type="checkbox" name="rEnabled" ${r.enabled !== false ? 'checked' : ''} />
          </label>
          <label class="cap-toggle-row">
            <span>Prefer Local ASMOSS to Save Cost</span>
            <input type="checkbox" name="rPreferAsmoss" ${r.preferLocalAsmoss !== false ? 'checked' : ''} />
          </label>
          <label class="cap-toggle-row">
            <span>Auto-Escalate Heavy Code Tasks to Claude Code</span>
            <input type="checkbox" name="rAutoClaude" ${r.autoEscalateCodeToClaude !== false ? 'checked' : ''} />
          </label>
          <div class="insp-grid-2">
            <div class="insp-field">
              <label>Routing Policy</label>
              <select name="rPolicy" class="hud-select">
                <option value="cost-saver" ${r.policy === 'cost-saver' ? 'selected' : ''}>cost-saver (ASMOSS Local First)</option>
                <option value="balanced" ${r.policy === 'balanced' ? 'selected' : ''}>balanced (ASMOSS + Claude Code)</option>
                <option value="performance" ${r.policy === 'performance' ? 'selected' : ''}>performance (Best Model per Task)</option>
                <option value="local-only" ${r.policy === 'local-only' ? 'selected' : ''}>local-only ($0 Strict ASMOSS)</option>
                <option value="claude-first" ${r.policy === 'claude-first' ? 'selected' : ''}>claude-first (Claude Primary + Cortex Fallback)</option>
              </select>
            </div>
            <div class="insp-field">
              <label>Fallback Chain (comma-separated)</label>
              <input name="rFallback" type="text" class="hud-input" value="${esc((r.fallbackChain || []).join(', '))}" />
            </div>
          </div>
          <div class="insp-field">
            <label>Custom Routing Rules (JSON array: pattern, target, label, enabled)</label>
            <textarea name="rRulesJson" class="hud-textarea" style="min-height:92px;">${esc(JSON.stringify(r.rules || [], null, 2))}</textarea>
          </div>
          <div class="insp-actions-row">
            <button type="submit" class="hud-btn hud-btn-cyan">Save J Router Config</button>
          </div>
        </section>
        <section class="insp-section">
          <div class="insp-sec-head"><span class="hud-kicker">J ROUTING TELEMETRY &amp; COST SAVINGS</span></div>
          <div id="capRouterLiveStats"></div>
        </section>
      </form>
    `;
    refreshCapabilitiesLiveStats();
  } else if (ui.capTab === 'voice') {
    body.innerHTML = `
      <form id="capVoiceForm" style="display:flex;flex-direction:column;gap:10px;">
        <section class="insp-section">
          <div class="insp-sec-head">
            <span class="hud-kicker">VOICE ENGINE SELECTION</span>
            <span class="insp-key-badge">${v.activeEngine === 'openai-live' ? 'OPENAI LIVE' : 'LOCAL VOICE'}</span>
          </div>
          <div class="insp-grid-2">
            <div class="insp-field">
              <label>Active Voice Engine</label>
              <select name="vEngine" class="hud-select">
                <option value="local" ${v.activeEngine === 'local' ? 'selected' : ''}>Local Voice Model</option>
                <option value="openai-live" ${v.activeEngine === 'openai-live' ? 'selected' : ''}>OpenAI Live Voice Model</option>
              </select>
            </div>
            <div class="insp-field">
              <label>Auto-Speak Responses</label>
              <select name="vAutoSpeak" class="hud-select">
                <option value="false" ${!v.autoSpeakResponses ? 'selected' : ''}>Off</option>
                <option value="true" ${v.autoSpeakResponses ? 'selected' : ''}>On (Speak Replies)</option>
              </select>
            </div>
          </div>
        </section>

        <section class="insp-section">
          <div class="insp-sec-head"><span class="hud-kicker">LOCAL VOICE MODEL (ZERO-COST STT / TTS)</span></div>
          <div class="insp-grid-2">
            <div class="insp-field">
              <label>Local STT Mode</label>
              <select name="vLocalSttMode" class="hud-select">
                <option value="browser-speech" ${vLoc.sttMode === 'browser-speech' ? 'selected' : ''}>Browser Speech / OS Dictation</option>
                <option value="local-whisper-http" ${vLoc.sttMode === 'local-whisper-http' ? 'selected' : ''}>Local Whisper HTTP Server</option>
              </select>
            </div>
            <div class="insp-field">
              <label>Local TTS Mode</label>
              <select name="vLocalTtsMode" class="hud-select">
                <option value="browser-synthesis" ${vLoc.ttsMode === 'browser-synthesis' ? 'selected' : ''}>Browser Local Speech Synthesis</option>
                <option value="local-tts-http" ${vLoc.ttsMode === 'local-tts-http' ? 'selected' : ''}>Local Kokoro / Piper HTTP</option>
              </select>
            </div>
          </div>
          <div class="insp-grid-2">
            <div class="insp-field">
              <label>Local STT Endpoint</label>
              <input name="vLocalSttEp" type="text" class="hud-input" value="${esc(vLoc.sttEndpoint || '')}" />
            </div>
            <div class="insp-field">
              <label>Local TTS Endpoint</label>
              <input name="vLocalTtsEp" type="text" class="hud-input" value="${esc(vLoc.ttsEndpoint || '')}" />
            </div>
          </div>
          <div class="insp-field">
            <label>Speech Rate (0.5–2.0)</label>
            <input name="vLocalRate" type="number" step="0.1" min="0.5" max="2" class="hud-input" value="${esc(vLoc.rate ?? 1.0)}" />
          </div>
        </section>

        <section class="insp-section">
          <div class="insp-sec-head">
            <span class="hud-kicker">OPENAI LIVE VOICE MODEL (REALTIME)</span>
            <span class="insp-key-badge">${vOai.hasApiKey || rt.hasOpenAIKey ? 'KEY READY' : 'NEEDS KEY'}</span>
          </div>
          <div class="insp-grid-2">
            <div class="insp-field">
              <label>Realtime Model</label>
              <input name="vOaiModel" type="text" class="hud-input" value="${esc(vOai.model || 'gpt-4o-realtime-preview')}" />
            </div>
            <div class="insp-field">
              <label>Voice</label>
              <select name="vOaiVoice" class="hud-select">
                ${['verse', 'alloy', 'ash', 'ballad', 'coral', 'echo', 'sage', 'shimmer']
                  .map((vn) => `<option value="${vn}" ${vOai.voice === vn ? 'selected' : ''}>${vn}</option>`)
                  .join('')}
              </select>
            </div>
          </div>
          <div class="insp-field">
            <label>OpenAI Voice API Key (${vOai.hasApiKey ? `Stored: ${esc(vOai.maskedKey)}` : 'Or uses GPT key'})</label>
            <input name="openaiVoiceApiKey" type="password" autocomplete="new-password" class="hud-input" placeholder="${vOai.hasApiKey ? 'Stored — enter new to replace' : 'sk-...'}" />
          </div>
          <div class="insp-field">
            <label>Realtime Voice Instructions</label>
            <textarea name="vOaiInstr" class="hud-textarea" style="min-height:48px;">${esc(vOai.instructions || '')}</textarea>
          </div>
          <div class="insp-actions-row">
            <button type="submit" class="hud-btn hud-btn-cyan">Save Voice Config</button>
            <button id="capTestSpeakBtn" type="button" class="hud-btn hud-btn-emerald">Test Voice Speak</button>
            <button id="capConnectLiveVoiceBtn" type="button" class="hud-btn hud-btn-amber">${ui.realtimePc ? 'Disconnect Live Voice' : 'Connect OpenAI Live'}</button>
          </div>
        </section>
      </form>
    `;
  } else if (ui.capTab === 'obsidian') {
    body.innerHTML = `
      <form id="capObsidianForm" style="display:flex;flex-direction:column;gap:10px;">
        <section class="insp-section">
          <div class="insp-sec-head">
            <span class="hud-kicker">OBSIDIAN VAULT INTEGRATION</span>
            <span class="insp-key-badge">${rt.obsidianVaultExists ? 'VAULT READY' : 'INITIALIZE ON SAVE'}</span>
          </div>
          <label class="cap-toggle-row">
            <span>Enable Obsidian Integration</span>
            <input type="checkbox" name="obsEnabled" ${obs.enabled !== false ? 'checked' : ''} />
          </label>
          <label class="cap-toggle-row">
            <span>Auto-Save AI Outputs to Daily SHADOW Note</span>
            <input type="checkbox" name="obsAutoSave" ${obs.autoSaveOutputs ? 'checked' : ''} />
          </label>
          <div class="insp-grid-2">
            <div class="insp-field">
              <label>Obsidian Vault Path</label>
              <input name="obsVaultPath" type="text" class="hud-input" value="${esc(obs.vaultPath || '')}" />
            </div>
            <div class="insp-field">
              <label>Output Subfolder</label>
              <input name="obsFolder" type="text" class="hud-input" value="${esc(obs.outputFolder || 'SHADOW-OS')}" />
            </div>
          </div>
          <div class="insp-actions-row">
            <button type="submit" class="hud-btn hud-btn-cyan">Save Obsidian Settings</button>
            <button id="capScanObsidianBtn" type="button" class="hud-btn hud-btn-emerald">Scan Vault</button>
            <button id="capSaveLastObsidianBtn" type="button" class="hud-mini-btn">Save Last Output</button>
          </div>
        </section>

        <section class="insp-section">
          <div class="insp-sec-head"><span class="hud-kicker">VAULT NOTES</span></div>
          <div style="display:flex;gap:6px;">
            <input id="capObsidianSearchInput" type="text" class="hud-input" value="${esc(ui.obsidianQuery || '')}" placeholder="Search markdown notes in vault..." />
            <button id="capObsidianSearchBtn" type="button" class="hud-mini-btn">Search</button>
          </div>
          <div id="capObsidianNotesList" style="display:flex;flex-direction:column;gap:6px;"></div>
          <div id="capObsidianPreviewBox" class="insp-code-box ${ui.obsidianPreview ? '' : 'hidden'}">${esc(ui.obsidianPreview || '')}</div>
        </section>
      </form>
    `;
  } else {
    body.innerHTML = `
      <form id="capCustomizeForm" style="display:flex;flex-direction:column;gap:10px;">
        <section class="insp-section">
          <div class="insp-sec-head"><span class="hud-kicker">FULL OS CUSTOMIZATION</span></div>
          <div class="insp-grid-2">
            <div class="insp-field">
              <label>Operator Name</label>
              <input name="custOperator" type="text" class="hud-input" value="${esc(cust.operatorName || 'SHADOW')}" />
            </div>
            <div class="insp-field">
              <label>Default Composer Target</label>
              <select name="custDefaultTarget" class="hud-select">
                <option value="j" ${cust.defaultTarget === 'j' ? 'selected' : ''}>J · Auto Router</option>
                <option value="openjarvis" ${cust.defaultTarget === 'openjarvis' ? 'selected' : ''}>OpenJarvis (Local Engine)</option>
                <option value="oj-react" ${cust.defaultTarget === 'oj-react' ? 'selected' : ''}>OpenJarvis · ReAct Agent</option>
                <option value="asmoss" ${cust.defaultTarget === 'asmoss' ? 'selected' : ''}>ASMOSS (Local)</option>
                <option value="cortex" ${cust.defaultTarget === 'cortex' ? 'selected' : ''}>Cortex (Secondary)</option>
                <option value="claude" ${cust.defaultTarget === 'claude' ? 'selected' : ''}>Claude Code</option>
                <option value="muse" ${cust.defaultTarget === 'muse' ? 'selected' : ''}>Muse</option>
                <option value="gpt" ${cust.defaultTarget === 'gpt' ? 'selected' : ''}>GPT</option>
                <option value="grok" ${cust.defaultTarget === 'grok' ? 'selected' : ''}>Grok</option>
                <option value="gemini" ${cust.defaultTarget === 'gemini' ? 'selected' : ''}>Gemini</option>
              </select>
            </div>
          </div>
          <div class="insp-grid-2">
            <div class="insp-field">
              <label>HUD Accent Color</label>
              <select name="custTheme" class="hud-select">
                <option value="stark" ${!cust.accentTheme || cust.accentTheme === 'stark' ? 'selected' : ''}>Holo Ice-Cyan &amp; Gold (Default)</option>
                <option value="cyan" ${cust.accentTheme === 'cyan' ? 'selected' : ''}>Cyber Cyan &amp; Emerald</option>
                <option value="emerald" ${cust.accentTheme === 'emerald' ? 'selected' : ''}>Matrix Emerald</option>
                <option value="amber" ${cust.accentTheme === 'amber' ? 'selected' : ''}>Solar Amber</option>
                <option value="violet" ${cust.accentTheme === 'violet' ? 'selected' : ''}>Quantum Violet</option>
                <option value="crimson" ${cust.accentTheme === 'crimson' ? 'selected' : ''}>Crimson Core</option>
                <option value="ember" ${cust.accentTheme === 'ember' ? 'selected' : ''}>Sacred Ember</option>
              </select>
            </div>
            <div class="insp-field">
              <label>Auto-Hide Side Panels on Startup</label>
              <select name="custAutoHide" class="hud-select">
                <option value="false" ${!cust.autoHideSidePanels ? 'selected' : ''}>Keep Side Panels Open</option>
                <option value="true" ${cust.autoHideSidePanels ? 'selected' : ''}>Hide Side Panels on Load</option>
              </select>
            </div>
          </div>
          <div class="insp-field">
            <label>Global System Prompt Prefix (prepended to routed prompts)</label>
            <textarea name="custPrefix" class="hud-textarea" style="min-height:64px;" placeholder="Optional global rules or persona prefix...">${esc(cust.systemPromptPrefix || '')}</textarea>
          </div>
          <div class="insp-actions-row">
            <button type="submit" class="hud-btn hud-btn-cyan">Save Customization</button>
            <button id="capResetDefaultsBtn" type="button" class="hud-btn hud-btn-crimson">Reset Defaults</button>
          </div>
        </section>
      </form>
    `;
  }
}

async function speakText(text) {
  const clean = String(text || '').trim();
  if (!clean) return;
  const caps = getCapabilities();
  const engine = caps.voice?.activeEngine || 'local';
  try {
    const res = await api('/api/voice/speak', 'POST', { text: clean, engine });
    if (res.audioBase64) {
      const audio = new Audio(`data:${res.mimeType || 'audio/mpeg'};base64,${res.audioBase64}`);
      await audio.play();
      return;
    }
  } catch (err) {
    if (engine === 'openai-live') {
      toast(err.message, 'warn');
    }
  }
  if ('speechSynthesis' in window) {
    window.speechSynthesis.cancel();
    const utter = new SpeechSynthesisUtterance(clean.slice(0, 600));
    utter.rate = Number(caps.voice?.local?.rate || 1.0);
    window.speechSynthesis.speak(utter);
  } else {
    toast('Browser speech synthesis unavailable.', 'warn');
  }
}

async function toggleOpenAiLiveVoice() {
  if (ui.realtimePc) {
    try {
      ui.realtimePc.close();
    } catch {
      // ignore
    }
    ui.realtimePc = null;
    document.getElementById('cmdVoiceBtn')?.classList.remove('is-listening');
    toast('OpenAI Live Voice disconnected.', 'info');
    if (!document.getElementById('capabilitiesOverlay')?.classList.contains('hidden')) {
      renderCapabilitiesBody();
    }
    return;
  }

  try {
    const { session } = await api('/api/voice/openai/session', 'POST', {});
    const ephemeralKey = session?.client_secret?.value;
    if (!ephemeralKey) {
      throw new Error('OpenAI Realtime did not return an ephemeral client token.');
    }
    const pc = new RTCPeerConnection();
    const audioEl = document.createElement('audio');
    audioEl.autoplay = true;
    pc.ontrack = (e) => {
      audioEl.srcObject = e.streams[0];
    };
    const ms = await navigator.mediaDevices.getUserMedia({ audio: true });
    ms.getTracks().forEach((track) => pc.addTrack(track, ms));
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    const model = getCapabilities().voice?.openaiLive?.model || 'gpt-4o-realtime-preview';
    const sdpRes = await fetch(`https://api.openai.com/v1/realtime?model=${encodeURIComponent(model)}`, {
      method: 'POST',
      body: offer.sdp,
      headers: {
        Authorization: `Bearer ${ephemeralKey}`,
        'Content-Type': 'application/sdp',
      },
    });
    if (!sdpRes.ok) {
      throw new Error(`OpenAI Realtime WebRTC handshake failed (${sdpRes.status}).`);
    }
    const answerSdp = await sdpRes.text();
    await pc.setRemoteDescription({ type: 'answer', sdp: answerSdp });
    ui.realtimePc = pc;
    document.getElementById('cmdVoiceBtn')?.classList.add('is-listening');
    toast('OpenAI Live Voice connected!', 'good');
    if (!document.getElementById('capabilitiesOverlay')?.classList.contains('hidden')) {
      renderCapabilitiesBody();
    }
  } catch (err) {
    toast(err.message, 'error');
  }
}

async function toggleVoiceInput() {
  const engine = getCapabilities().voice?.activeEngine || 'local';
  if (engine === 'openai-live') {
    await toggleOpenAiLiveVoice();
    return;
  }
  const micBtn = document.getElementById('cmdVoiceBtn');

  // Prefer OpenJarvis faster-whisper neural STT when online & MediaRecorder supported
  const ojSpeechReady = Boolean(
    getCapabilities().openjarvis?.useForSpeech !== false &&
      ui.serverState?.runtimeInfo?.openjarvisOnline &&
      ui.serverState?.runtimeInfo?.openjarvisSpeechReady &&
      typeof MediaRecorder !== 'undefined' &&
      navigator.mediaDevices?.getUserMedia
  );

  if (ojSpeechReady) {
    if (ui.voiceListening && ui.voiceRecorder) {
      ui.voiceRecorder.stop();
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const chunks = [];
      const recorder = new MediaRecorder(stream);
      ui.voiceRecorder = recorder;
      ui.voiceStream = stream;
      ui.voiceListening = true;
      micBtn?.classList.add('is-listening');

      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) chunks.push(ev.data);
      };
      recorder.onstop = async () => {
        ui.voiceListening = false;
        micBtn?.classList.remove('is-listening');
        stream.getTracks().forEach((t) => t.stop());
        ui.voiceRecorder = null;
        ui.voiceStream = null;
        try {
          const blob = new Blob(chunks, { type: recorder.mimeType || 'audio/webm' });
          const buf = await blob.arrayBuffer();
          const bytes = new Uint8Array(buf);
          let binary = '';
          for (let i = 0; i < bytes.length; i += 1) {
            binary += String.fromCharCode(bytes[i]);
          }
          const audioBase64 = btoa(binary);
          toast('Transcribing with OpenJarvis Whisper...', 'info');
          const res = await api('/api/openjarvis/speech/transcribe', 'POST', {
            audioBase64,
            filename: 'recording.webm',
            mimeType: blob.type || 'audio/webm',
          });
          const inp = document.getElementById('cmdPromptInput');
          if (inp && res.text) {
            inp.value = res.text;
            inp.focus();
            toast('Transcribed via OpenJarvis.', 'good');
          } else {
            toast('No speech detected.', 'warn');
          }
        } catch (err) {
          toast(err.message, 'error');
        }
      };
      recorder.start();
      toast('Listening (OpenJarvis Whisper — click mic to stop)...', 'info');
      return;
    } catch {
      ui.voiceListening = false;
      micBtn?.classList.remove('is-listening');
    }
  }

  const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SpeechRec) {
    toast('Local Web Speech Recognition not supported in this browser; configure local Whisper HTTP in System -> Voice.', 'warn');
    return;
  }
  if (ui.voiceListening && ui.voiceRecognition) {
    ui.voiceRecognition.stop();
    ui.voiceListening = false;
    micBtn?.classList.remove('is-listening');
    return;
  }
  const rec = new SpeechRec();
  rec.lang = 'en-US';
  rec.interimResults = true;
  rec.continuous = false;
  ui.voiceRecognition = rec;
  ui.voiceListening = true;
  micBtn?.classList.add('is-listening');
  rec.onresult = (event) => {
    const transcript = Array.from(event.results)
      .map((r) => r[0]?.transcript || '')
      .join(' ')
      .trim();
    const inp = document.getElementById('cmdPromptInput');
    if (inp) inp.value = transcript;
  };
  rec.onerror = (ev) => {
    ui.voiceListening = false;
    micBtn?.classList.remove('is-listening');
    toast(`Local voice error: ${ev.error || 'mic unavailable'}`, 'warn');
  };
  rec.onend = () => {
    ui.voiceListening = false;
    micBtn?.classList.remove('is-listening');
  };
  rec.start();
  toast('Local voice listening...', 'info');
}

/* ============================================================================
   ACTIONS & EVENT BINDING
   ============================================================================ */
async function triggerProbe() {
  try {
    const res = await api('/api/runtime/probe', 'POST', {});
    if (res.bots && ui.serverState) {
      ui.serverState.bots = res.bots;
      ui.serverState.agents = res.agents || res.bots;
      if (res.antigravity) ui.serverState.antigravity = res.antigravity;
      if (res.capabilities) ui.serverState.capabilities = res.capabilities;
      ui.serverState.runtimeInfo = res.runtimeInfo;
      renderAllZones();
    }
    toast('Runtime mesh probe complete.', 'good');
  } catch (err) {
    toast(err.message, 'error');
  }
}

async function triggerLaunch() {
  try {
    const runs = ui.serverState?.runs || [];
    const ready = runs.find((r) => r.status === 'ready');
    if (!ready) {
      toast('No completed build ready to launch yet. Click BUILD with a prompt first.', 'warn');
      return;
    }
    const { app } = await api(`/api/runs/${encodeURIComponent(ready.id)}/launch`, 'POST', {});
    window.open(app.url, '_blank', 'noopener');
    toast(`Launched ${app.name}`, 'good');
  } catch (err) {
    toast(err.message, 'error');
  }
}

function applyServerState(nextState) {
  if (!nextState) return;
  ui.serverState = nextState;
  renderAllZones();
}

function selectBotTarget(botId) {
  if (BOT_ORDER.includes(botId) || botId === 'antigravity') {
    ui.selectedBotId = botId;
  }
  const sel = document.getElementById('cmdTargetSelect');
  const validTargets = new Set([...BOT_ORDER, 'antigravity', 'all', 'j', 'asmoss', 'cortex', 'openjarvis', 'oj-react', 'oj-research']);
  if (sel && validTargets.has(botId)) {
    sel.value = botId;
  }
  renderAllZones();
}

function syncSidePanels() {
  const band = document.getElementById('hudMainBand');
  const leftBtn = document.getElementById('toggleLeftPanelBtn');
  const rightBtn = document.getElementById('toggleRightPanelBtn');
  const bothBtn = document.getElementById('toggleBothPanelsBtn');
  if (band) {
    band.classList.toggle('is-left-collapsed', !ui.leftPanelOpen);
    band.classList.toggle('is-right-collapsed', !ui.rightPanelOpen);
  }
  if (leftBtn) {
    leftBtn.setAttribute('aria-expanded', String(ui.leftPanelOpen));
    const arrow = leftBtn.querySelector('.side-handle-arrow');
    if (arrow) arrow.style.transform = ui.leftPanelOpen ? 'rotate(0deg)' : 'rotate(180deg)';
  }
  if (rightBtn) {
    rightBtn.setAttribute('aria-expanded', String(ui.rightPanelOpen));
    const arrow = rightBtn.querySelector('.side-handle-arrow');
    if (arrow) arrow.style.transform = ui.rightPanelOpen ? 'rotate(0deg)' : 'rotate(180deg)';
  }
  if (bothBtn) {
    const bothHidden = !ui.leftPanelOpen && !ui.rightPanelOpen;
    bothBtn.textContent = bothHidden ? 'Show sides' : 'Hide sides';
    bothBtn.classList.toggle('is-active', bothHidden);
    bothBtn.setAttribute('aria-pressed', String(bothHidden));
  }
}

function toggleBothSidePanels() {
  const shouldOpen = !ui.leftPanelOpen && !ui.rightPanelOpen;
  ui.leftPanelOpen = shouldOpen;
  ui.rightPanelOpen = shouldOpen;
  syncSidePanels();
}

function bindEvents() {
  ojStudio.bindEvents();

  // Slideable side panels
  document.getElementById('toggleLeftPanelBtn')?.addEventListener('click', () => {
    ui.leftPanelOpen = !ui.leftPanelOpen;
    syncSidePanels();
  });
  document.getElementById('toggleRightPanelBtn')?.addEventListener('click', () => {
    ui.rightPanelOpen = !ui.rightPanelOpen;
    syncSidePanels();
  });
  document.getElementById('hideLeftPanelBtn')?.addEventListener('click', () => {
    ui.leftPanelOpen = false;
    syncSidePanels();
  });
  document.getElementById('hideRightPanelBtn')?.addEventListener('click', () => {
    ui.rightPanelOpen = false;
    syncSidePanels();
  });
  document.getElementById('hudMainBand')?.addEventListener('transitionend', (e) => {
    if (e.target.id === 'hudMainBand' && e.propertyName === 'grid-template-columns') {
      if (ui.chatPinnedToBottom) scrollCenterChatToBottom({ smooth: false });
      else syncCenterChatFades();
    }
  });

  // Composer "+" menu
  const plusBtn = document.getElementById('cmdPlusBtn');
  const plusMenu = document.getElementById('cmdPlusMenu');
  plusBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    if (!plusMenu) return;
    const isHidden = plusMenu.classList.toggle('hidden');
    plusBtn.setAttribute('aria-expanded', String(!isHidden));
  });
  plusMenu?.addEventListener('click', async (e) => {
    const item = e.target.closest('[data-plus-action]');
    if (!item) return;
    plusMenu.classList.add('hidden');
    plusBtn?.setAttribute('aria-expanded', 'false');
    const act = item.dataset.plusAction;
    if (act === 'openjarvis') {
      ojStudio.open('core');
    } else if (act === 'oj-memory-index') {
      try {
        toast('Indexing workspace into OpenJarvis SQLite FTS5 memory...', 'info');
        const res = await api('/api/openjarvis/memory/index', 'POST', {});
        toast(`Indexed ${res.chunks_indexed || 0} chunks into OpenJarvis memory.`, 'good');
      } catch (err) {
        toast(err.message, 'error');
      }
    } else if (act === 'system') {
      openCapabilitiesDrawer('backends');
    } else if (act === 'obsidian-attach') {
      openCapabilitiesDrawer('obsidian');
    } else if (act === 'obsidian-save') {
      if (!ui.lastOutputText) {
        openCapabilitiesDrawer('obsidian');
        toast('No recent response yet; open Obsidian panel to write a note.', 'info');
        return;
      }
      try {
        const res = await api('/api/obsidian/save', 'POST', {
          title: `SHADOW-${new Date().toISOString().slice(0, 10)}`,
          append: true,
          tags: ['shadow-os', ui.lastOutputBot || 'assistant'],
          content: `### ${(ui.lastOutputBot || 'SHADOW').toUpperCase()}\n${ui.lastOutputText}`,
        });
        toast(`Saved to Obsidian: ${res.path}`, 'good');
      } catch (err) {
        toast(err.message, 'error');
      }
    } else if (act === 'clone') {
      openRepoModal();
    } else if (act === 'probe') {
      await triggerProbe();
    } else if (act === 'test-all') {
      try {
        const res = await api('/api/bots/broadcast', 'POST', { prompt: 'Run mesh diagnostic check' });
        applyServerState(res.state);
        toast('5-bot mesh broadcast complete.', 'good');
      } catch (err) {
        toast(err.message, 'error');
      }
    } else if (act === 'config') {
      openBotInspector(ui.selectedBotId || 'claude', 'inspConfigSection');
    }
  });
  document.addEventListener('click', (e) => {
    if (plusMenu && !plusMenu.classList.contains('hidden') && !e.target.closest('.composer-plus-wrap')) {
      plusMenu.classList.add('hidden');
      plusBtn?.setAttribute('aria-expanded', 'false');
    }
  });

  // Zone 1
  document.getElementById('z1CoreBadgeBtn')?.addEventListener('click', () => {
    ui.activeTab = 'COMMAND';
    if (ui.centerMessages.length > 0) {
      ui.hubExpandedView = !ui.hubExpandedView;
      syncCenterHubState();
    }
    renderAllZones();
  });
  document.getElementById('z1InspectorTrigger')?.addEventListener('click', () => {
    openBotInspector(ui.selectedBotId || 'claude');
  });

  // Zone 2 Quick Pills
  document.getElementById('hudQuickPills')?.addEventListener('click', async (e) => {
    const pill = e.target.closest('[data-quick]');
    if (!pill) return;
    const action = pill.dataset.quick;
    if (action === 'prompt') {
      document.getElementById('cmdPromptInput')?.focus();
    } else if (action === 'openjarvis') {
      ojStudio.open('core');
    } else if (action === 'probe') {
      await triggerProbe();
    } else if (action === 'clone') {
      openRepoModal();
    } else if (action === 'test-all') {
      try {
        const res = await api('/api/bots/broadcast', 'POST', { prompt: 'Run mesh diagnostic check' });
        applyServerState(res.state);
        toast('5-bot mesh broadcast complete.', 'good');
      } catch (err) {
        toast(err.message, 'error');
      }
    } else if (action === 'sim-429') {
      try {
        const target = ui.selectedBotId || 'claude';
        const res = await api(`/api/bots/${encodeURIComponent(target)}/action`, 'POST', {
          action: 'simulate-limit',
          resetAfterMs: 8000,
        });
        applyServerState(res.state);
        toast(`Simulated HTTP 429 cooldown on ${target}.`, 'warn');
      } catch (err) {
        toast(err.message, 'error');
      }
    } else if (action === 'launch') {
      await triggerLaunch();
    } else if (action === 'config') {
      openBotInspector(ui.selectedBotId || 'claude', 'inspConfigSection');
    } else if (action === 'system') {
      openCapabilitiesDrawer('backends');
    } else if (action === 'toggle-panels') {
      toggleBothSidePanels();
    }
  });

  // Composer System, Voice & Obsidian attachment controls
  document.getElementById('cmdSystemBtn')?.addEventListener('click', () => {
    openCapabilitiesDrawer('backends');
  });
  document.getElementById('cmdObsidianClearBtn')?.addEventListener('click', () => {
    ui.attachedObsidianNote = null;
    applyCustomization();
  });
  document.getElementById('cmdVoiceModeBtn')?.addEventListener('click', async () => {
    const cur = getCapabilities().voice?.activeEngine || 'local';
    const next = cur === 'openai-live' ? 'local' : 'openai-live';
    try {
      const res = await api('/api/capabilities', 'PATCH', { voice: { activeEngine: next } });
      applyServerState(res.state);
      toast(`Voice engine: ${next === 'openai-live' ? 'OpenAI Live Voice' : 'Local Voice Model'}`, 'info');
    } catch (err) {
      toast(err.message, 'error');
    }
  });
  document.getElementById('cmdVoiceBtn')?.addEventListener('click', toggleVoiceInput);

  // Zone 7 Bottom Composer Form (supports J Router, ASMOSS, Cortex, @bot mentions, /actions & Obsidian context)
  document.getElementById('commandDispatchForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const inputEl = document.getElementById('cmdPromptInput');
    const selectEl = document.getElementById('cmdTargetSelect');
    const raw = inputEl?.value || '';
    let prompt = raw.trim();
    if (!prompt) {
      toast('Enter a command or prompt first.', 'warn');
      return;
    }

    // Handle slash actions in composer
    if (/^\/openjarvis\b|^\/oj\b/i.test(prompt)) {
      if (inputEl) inputEl.value = '';
      ojStudio.open('core');
      return;
    }
    if (/^\/traces?\b/i.test(prompt)) {
      if (inputEl) inputEl.value = '';
      ojStudio.open('traces');
      return;
    }
    if (/^\/digest\b/i.test(prompt)) {
      if (inputEl) inputEl.value = '';
      ojStudio.open('connectors');
      return;
    }
    if (/^\/doctor\b/i.test(prompt)) {
      if (inputEl) inputEl.value = '';
      ojStudio.open('core');
      return;
    }
    if (/^\/memory\s+/i.test(prompt)) {
      const q = prompt.replace(/^\/memory\s+/i, '').trim();
      if (inputEl) inputEl.value = '';
      const turnId = addCenterTurn({ prompt: `/memory ${q}`, targetLabel: 'OPENJARVIS MEMORY' });
      try {
        const res = await api('/api/openjarvis/memory/search', 'POST', { query: q });
        const items = res.results || [];
        resolveCenterTurn(turnId, [
          {
            label: 'OPENJARVIS MEMORY',
            text: items.length
              ? items.map((r, i) => `${i + 1}. [score ${Number(r.score || 0).toFixed(2)}] ${r.content}`).join('\n\n')
              : 'No matching entries found in OpenJarvis memory.',
          },
        ]);
      } catch (err) {
        resolveCenterTurn(turnId, [{ label: 'OPENJARVIS MEMORY', text: err.message, isError: true }]);
      }
      return;
    }
    if (/^\/research\s+/i.test(prompt)) {
      prompt = `@oj-research ${prompt.replace(/^\/research\s+/i, '').trim()}`;
    }
    if (/^\/probe\b/i.test(prompt)) {
      if (inputEl) inputEl.value = '';
      await triggerProbe();
      return;
    }
    if (/^\/repos?\b/i.test(prompt)) {
      if (inputEl) inputEl.value = '';
      openRepoModal();
      return;
    }
    if (/^\/config\b/i.test(prompt)) {
      if (inputEl) inputEl.value = '';
      openBotInspector(ui.selectedBotId || 'claude', 'inspConfigSection');
      return;
    }
    if (/^\/system\b|^\/settings\b/i.test(prompt)) {
      if (inputEl) inputEl.value = '';
      openCapabilitiesDrawer('backends');
      return;
    }
    if (/^\/obsidian\b/i.test(prompt)) {
      if (inputEl) inputEl.value = '';
      openCapabilitiesDrawer('obsidian');
      return;
    }
    if (/^\/voice\b/i.test(prompt)) {
      if (inputEl) inputEl.value = '';
      await toggleVoiceInput();
      return;
    }
    if (/^\/launch\b/i.test(prompt)) {
      if (inputEl) inputEl.value = '';
      await triggerLaunch();
      return;
    }
    if (/^\/build\s+/i.test(prompt)) {
      const goal = prompt.replace(/^\/build\s+/i, '').trim();
      if (goal) {
        if (inputEl) inputEl.value = '';
        const turnId = addCenterTurn({ prompt: `/build ${goal}`, targetLabel: 'ORCHESTRATOR' });
        try {
          const created = await api('/api/runs', 'POST', { goal });
          const fresh = await api('/api/state');
          applyServerState(fresh);
          resolveCenterTurn(turnId, [
            {
              label: 'SHADOW ORCHESTRATOR',
              text: `Started 5-bot orchestrated build for: ${goal}\nRun ID: ${created.run?.id || 'active'} — tracking progress across Muse, Claude, GPT, Grok, and Gemini.`,
            },
          ]);
          toast('Orchestrated 5-bot build started.', 'good');
        } catch (err) {
          resolveCenterTurn(turnId, [{ label: 'ORCHESTRATOR', text: err.message, isError: true }]);
          toast(err.message, 'error');
        }
      }
      return;
    }

    // Optional @mention target override (e.g. "@gpt", "@asmoss", "@cortex", "@j")
    let target = selectEl?.value || 'j';
    const mentionMatch = prompt.match(/^@(j|asmoss|cortex|openjarvis|oj-react|oj-research|antigravity|claude|muse|gpt|grok|gemini|all)\b\s*(.*)$/i);
    if (mentionMatch) {
      target = mentionMatch[1].toLowerCase();
      prompt = mentionMatch[2].trim();
      selectBotTarget(target);
      if (!prompt) {
        if (inputEl) inputEl.value = '';
        toast(`Selected ${target.toUpperCase()}.`, 'info');
        return;
      }
    }

    if (inputEl) inputEl.value = '';
    const turnId = addCenterTurn({ prompt, targetLabel: target.toUpperCase() });

    try {
      if (target === 'all') {
        const res = await api('/api/bots/broadcast', 'POST', { prompt });
        applyServerState(res.state);
        const broadcastReplies = Object.entries(res.results || {}).map(([botId, r]) => ({
          label: botId.toUpperCase(),
          text: r?.error ? r.error : r?.output || '',
          latencyMs: r?.latencyMs,
          isError: Boolean(r?.error),
        }));
        resolveCenterTurn(
          turnId,
          broadcastReplies.length ? broadcastReplies : [{ label: 'ALL', text: 'Broadcast complete.' }]
        );
        toast('Broadcast dispatched to all 5 bots.', 'good');
      } else if (
        target === 'j' ||
        target === 'asmoss' ||
        target === 'cortex' ||
        target === 'openjarvis' ||
        target === 'oj-react' ||
        target === 'oj-research' ||
        ui.attachedObsidianNote ||
        getCapabilities().customization?.systemPromptPrefix
      ) {
        const res = await api('/api/router/dispatch', 'POST', {
          prompt,
          target,
          obsidianNotePath: ui.attachedObsidianNote?.path || null,
        });
        ui.lastOutputText = res.result?.output || '';
        ui.lastOutputBot = res.decision?.target || target;
        if (BOT_ORDER.includes(res.decision?.target)) {
          ui.selectedBotId = res.decision.target;
        }
        applyServerState(res.state);
        const viaLabel =
          res.decision?.router === 'J'
            ? `J → ${String(res.decision.target || '').toUpperCase()}`
            : String(res.decision?.target || target).toUpperCase();
        resolveCenterTurn(turnId, [
          {
            label: viaLabel,
            text: res.result?.output || '',
            latencyMs: res.result?.latencyMs,
            transport: res.result?.transport,
          },
        ]);
        toast(`${viaLabel} responded (${res.result?.latencyMs || 0}ms).`, 'good');
        if (getCapabilities().voice?.autoSpeakResponses && res.result?.output) {
          speakText(res.result.output);
        }
      } else {
        const res = await api(`/api/bots/${encodeURIComponent(target)}/prompt`, 'POST', { prompt });
        ui.lastOutputText = res.result?.output || '';
        ui.lastOutputBot = target;
        applyServerState(res.state);
        const botLabel = (res.bot?.name || target).toUpperCase();
        resolveCenterTurn(turnId, [
          {
            label: botLabel,
            text: res.result?.output || '',
            latencyMs: res.result?.latencyMs,
            transport: res.result?.transport,
          },
        ]);
        toast(`${res.bot?.name || target} responded (${res.result?.latencyMs || 0}ms).`, 'good');
        if (getCapabilities().voice?.autoSpeakResponses && res.result?.output) {
          speakText(res.result.output);
        }
      }
    } catch (err) {
      resolveCenterTurn(turnId, [{ label: target.toUpperCase(), text: err.message, isError: true }]);
      toast(err.message, 'error');
      try {
        const fresh = await api('/api/state');
        applyServerState(fresh);
      } catch {
        // ignore secondary fetch error
      }
    }
  });

  document.getElementById('cmdBuildBtn')?.addEventListener('click', async () => {
    const inputEl = document.getElementById('cmdPromptInput');
    const goal = (inputEl?.value || '').trim();
    if (!goal) {
      toast('Enter a build goal in Command Dispatch first.', 'warn');
      return;
    }
    if (inputEl) inputEl.value = '';
    const turnId = addCenterTurn({ prompt: goal, targetLabel: 'ORCHESTRATOR' });
    try {
      const created = await api('/api/runs', 'POST', { goal });
      const fresh = await api('/api/state');
      applyServerState(fresh);
      resolveCenterTurn(turnId, [
        {
          label: 'SHADOW ORCHESTRATOR',
          text: `Started 5-bot orchestrated build for: ${goal}\nRun ID: ${created.run?.id || 'active'} — tracking progress across Muse, Claude, GPT, Grok, and Gemini.`,
        },
      ]);
      toast('Orchestrated 5-bot build started.', 'good');
    } catch (err) {
      resolveCenterTurn(turnId, [{ label: 'ORCHESTRATOR', text: err.message, isError: true }]);
      toast(err.message, 'error');
    }
  });

  document.getElementById('cmdTargetSelect')?.addEventListener('change', (e) => {
    selectBotTarget(e.target.value);
  });

  document.getElementById('cmdEditConfigBtn')?.addEventListener('click', () => {
    const selVal = document.getElementById('cmdTargetSelect')?.value;
    const botId = (BOT_ORDER.includes(selVal) || selVal === 'antigravity') ? selVal : ui.selectedBotId || 'claude';
    openBotInspector(botId, 'inspConfigSection');
  });

  // Zone 4 Log Filter Dots
  document.querySelector('.z4-log-dots')?.addEventListener('click', (e) => {
    const dot = e.target.closest('[data-log-filter]');
    if (!dot) return;
    ui.logFilter = dot.dataset.logFilter;
    updateZone4();
  });

  // Zone 5 Radial Core Wedges & Nodes
  document.getElementById('shadowCoreSvg')?.addEventListener('click', async (e) => {
    const wedge = e.target.closest('[data-wedge-action]');
    if (!wedge) return;
    const act = wedge.getAttribute('data-wedge-action') || '';
    if (act.startsWith('bot:')) {
      const botId = act.slice(4);
      selectBotTarget(botId);
      openBotInspector(botId);
    } else if (act.startsWith('tab:')) {
      ui.activeTab = act.slice(4);
      if (ui.activeTab === 'MCP') {
        openBotInspector(ui.selectedBotId || 'claude', 'inspMcpSection');
      } else if (ui.activeTab === 'SKILLS') {
        openBotInspector(ui.selectedBotId || 'claude', 'inspSkillsSection');
      } else if (ui.activeTab === 'RUNS') {
        ui.rightPanelOpen = true;
        syncSidePanels();
        renderAllZones();
      } else {
        renderAllZones();
      }
    } else if (act.startsWith('inspector:')) {
      openBotInspector(ui.selectedBotId || 'claude', act.slice(10));
    } else if (act === 'focus:prompt') {
      document.getElementById('cmdPromptInput')?.focus();
    } else if (act === 'repos') {
      openRepoModal();
    } else if (act === 'probe') {
      await triggerProbe();
    } else if (act === 'launch') {
      await triggerLaunch();
    } else if (act === 'pause:active' || act === 'resume:active') {
      const target = ui.selectedBotId || 'claude';
      const action = act.startsWith('pause') ? 'pause' : 'resume';
      try {
        const res = await api(`/api/bots/${encodeURIComponent(target)}/action`, 'POST', { action });
        applyServerState(res.state);
        toast(`${target} ${action}d.`, 'info');
      } catch (err) {
        toast(err.message, 'error');
      }
    }
  });

  // Zone 6 Bot Cards
  document.getElementById('z6BotCards')?.addEventListener('click', (e) => {
    const promptBtn = e.target.closest('[data-bot-prompt]');
    if (promptBtn) {
      selectBotTarget(promptBtn.dataset.botPrompt);
      document.getElementById('cmdPromptInput')?.focus();
      return;
    }
    const cfgBtn = e.target.closest('[data-bot-config]');
    if (cfgBtn) {
      openBotInspector(cfgBtn.dataset.botConfig);
    }
  });

  // Zone 3 Merged System Controls (Pause All, Probe, Launch)

  document.getElementById('z7PauseAllBtn')?.addEventListener('click', async () => {
    const bots = getBots();
    const allPaused = bots.length > 0 && bots.every((b) => b.status === 'standby');
    const action = allPaused ? 'resume' : 'pause';
    try {
      await Promise.all(
        bots.map((b) => api(`/api/bots/${encodeURIComponent(b.id)}/action`, 'POST', { action }))
      );
      const fresh = await api('/api/state');
      applyServerState(fresh);
      toast(allPaused ? 'All bots resumed.' : 'All bots paused.', 'info');
    } catch (err) {
      toast(err.message, 'error');
    }
  });
  document.getElementById('z7ProbeBtn')?.addEventListener('click', triggerProbe);
  document.getElementById('z7LaunchBtn')?.addEventListener('click', triggerLaunch);

  // Inspector Drawer Close & Jump Tabs & Form Submissions
  document.getElementById('closeDrawerBtn')?.addEventListener('click', closeInspector);
  document.getElementById('inspectorOverlay')?.addEventListener('click', (e) => {
    if (e.target.id === 'inspectorOverlay') closeInspector();
  });
  document.getElementById('drawerTabs')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-jump]');
    if (!btn) return;
    document.querySelectorAll('#drawerTabs .drawer-jump-btn').forEach((b) => {
      b.classList.toggle('is-active', b === btn);
    });
    const sec = document.getElementById(btn.dataset.jump);
    if (sec) sec.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });

  const drawerBody = document.getElementById('drawerBody');
  drawerBody?.addEventListener('click', async (e) => {
    if (!ui.inspectorBotId) return;
    const botId = ui.inspectorBotId;

    const actionBtn = e.target.closest('[data-insp-action]');
    if (actionBtn) {
      try {
        const res = await api(`/api/bots/${encodeURIComponent(botId)}/action`, 'POST', {
          action: actionBtn.dataset.inspAction,
          resetAfterMs: 8000,
        });
        applyServerState(res.state);
        toast(`Executed ${actionBtn.dataset.inspAction} on ${botId}.`, 'good');
      } catch (err) {
        toast(err.message, 'error');
      }
      return;
    }

    if (e.target.id === 'inspClearKeyBtn') {
      try {
        const res = await api(`/api/bots/${encodeURIComponent(botId)}/config`, 'PATCH', { apiKey: '' });
        const keyInput = document.getElementById('inspApiKeyInput');
        if (keyInput) keyInput.value = '';
        applyServerState(res.state);
        toast('Stored API key cleared.', 'info');
      } catch (err) {
        toast(err.message, 'error');
      }
      return;
    }

    const mcpBtn = e.target.closest('[data-toggle-mcp]');
    if (mcpBtn) {
      try {
        await api(`/api/agents/${encodeURIComponent(botId)}/mcp/${encodeURIComponent(mcpBtn.dataset.toggleMcp)}/toggle`, 'POST', {});
        const fresh = await api('/api/state');
        applyServerState(fresh);
      } catch (err) {
        toast(err.message, 'error');
      }
      return;
    }

    const skillBtn = e.target.closest('[data-toggle-skill]');
    if (skillBtn) {
      try {
        await api(`/api/agents/${encodeURIComponent(botId)}/skills/${encodeURIComponent(skillBtn.dataset.toggleSkill)}/toggle`, 'POST', {});
        const fresh = await api('/api/state');
        applyServerState(fresh);
      } catch (err) {
        toast(err.message, 'error');
      }
      return;
    }

    const plugBtn = e.target.closest('[data-toggle-plugin]');
    if (plugBtn) {
      try {
        await api(`/api/agents/${encodeURIComponent(botId)}/plugins/${encodeURIComponent(plugBtn.dataset.togglePlugin)}/toggle`, 'POST', {});
        const fresh = await api('/api/state');
        applyServerState(fresh);
      } catch (err) {
        toast(err.message, 'error');
      }
    }
  });

  drawerBody?.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!ui.inspectorBotId) return;
    const botId = ui.inspectorBotId;

    if (e.target.id === 'inspectorConfigForm') {
      const fd = new FormData(e.target);
      const tempRaw = String(fd.get('temperature') ?? '').trim();
      const maxTokRaw = String(fd.get('maxTokens') ?? '').trim();
      if (!tempRaw || !maxTokRaw) {
        toast('Temperature and Max Tokens are required.', 'warn');
        return;
      }
      const payload = {
        model: String(fd.get('model') || '').trim(),
        endpoint: String(fd.get('endpoint') || '').trim(),
        executionMode: String(fd.get('executionMode') || 'auto'),
        temperature: Number(tempRaw),
        maxTokens: Number(maxTokRaw),
        systemInstructions: String(fd.get('systemInstructions') ?? ''),
      };
      const newKey = String(fd.get('apiKey') || '').trim();
      if (newKey.length > 0) {
        payload.apiKey = newKey;
      }
      try {
        const res = await api(`/api/bots/${encodeURIComponent(botId)}/config`, 'PATCH', payload);
        const keyInput = document.getElementById('inspApiKeyInput');
        if (keyInput) keyInput.value = '';
        applyServerState(res.state);
        toast('Configuration saved to disk.', 'good');
      } catch (err) {
        toast(err.message, 'error');
      }
      return;
    }

    if (e.target.id === 'inspPromptForm') {
      const input = document.getElementById('inspPromptInput');
      const prompt = (input?.value || '').trim();
      if (!prompt) {
        toast('Enter a prompt first.', 'warn');
        return;
      }
      try {
        const res = await api(`/api/bots/${encodeURIComponent(botId)}/prompt`, 'POST', { prompt });
        if (input) input.value = '';
        applyServerState(res.state);
        toast(`${res.bot?.name || botId} replied.`, 'good');
      } catch (err) {
        toast(err.message, 'error');
      }
      return;
    }

    if (e.target.id === 'addMcpForm') {
      const fd = new FormData(e.target);
      const toolsRaw = String(fd.get('tools') || '');
      const tools = toolsRaw.split(',').map((s) => s.trim()).filter(Boolean);
      try {
        await api(`/api/agents/${encodeURIComponent(botId)}/mcp`, 'POST', {
          name: String(fd.get('name') || '').trim(),
          transport: String(fd.get('transport') || 'stdio'),
          endpoint: String(fd.get('endpoint') || '').trim(),
          tools,
        });
        e.target.reset();
        const fresh = await api('/api/state');
        applyServerState(fresh);
        toast('MCP server added.', 'good');
      } catch (err) {
        toast(err.message, 'error');
      }
      return;
    }

    if (e.target.id === 'addSkillForm') {
      const fd = new FormData(e.target);
      try {
        await api(`/api/agents/${encodeURIComponent(botId)}/skills`, 'POST', {
          name: String(fd.get('name') || '').trim(),
          description: String(fd.get('description') || '').trim(),
          content: String(fd.get('content') || ''),
        });
        e.target.reset();
        const fresh = await api('/api/state');
        applyServerState(fresh);
        toast('Skill attached.', 'good');
      } catch (err) {
        toast(err.message, 'error');
      }
    }
  });

  // Repo Modal Events
  document.getElementById('closeRepoModalBtn')?.addEventListener('click', closeRepoModal);
  document.getElementById('repoModalOverlay')?.addEventListener('click', (e) => {
    if (e.target.id === 'repoModalOverlay') closeRepoModal();
  });

  document.getElementById('cloneRepoForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = document.getElementById('repoUrlInput');
    const repoUrl = (input?.value || '').trim();
    if (!repoUrl) {
      toast('Enter a GitHub repository URL or owner/repo.', 'warn');
      return;
    }
    try {
      await api('/api/repos/clone', 'POST', { repoUrl });
      if (input) input.value = '';
      const fresh = await api('/api/state');
      applyServerState(fresh);
      renderRepoList();
      toast('Repository cloned.', 'good');
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  document.getElementById('repoListContainer')?.addEventListener('click', async (e) => {
    const filesBtn = e.target.closest('[data-repo-files]');
    if (filesBtn) {
      try {
        const { repo, entries } = await api(`/api/repos/${encodeURIComponent(filesBtn.dataset.repoFiles)}/files`);
        const box = document.getElementById('repoFilesContainer');
        if (box) {
          box.classList.remove('hidden');
          box.innerHTML = `
            <div style="color:var(--hud-cyan);font-weight:700;">${esc(repo.name)} (${esc(repo.localPath)})</div>
            ${entries.map((it) => `<div>${it.type === 'dir' ? '[DIR]' : '[FILE]'} ${esc(it.name)}</div>`).join('') || '<div>Empty repository</div>'}
          `;
        }
      } catch (err) {
        toast(err.message, 'error');
      }
      return;
    }

    const pullBtn = e.target.closest('[data-repo-pull]');
    if (pullBtn) {
      try {
        await api(`/api/repos/${encodeURIComponent(pullBtn.dataset.repoPull)}/pull`, 'POST', {});
        const fresh = await api('/api/state');
        applyServerState(fresh);
        toast('Repository synced.', 'good');
      } catch (err) {
        toast(err.message, 'error');
      }
      return;
    }

    const delBtn = e.target.closest('[data-repo-delete]');
    if (delBtn) {
      try {
        await api(`/api/repos/${encodeURIComponent(delBtn.dataset.repoDelete)}`, 'DELETE');
        const fresh = await api('/api/state');
        applyServerState(fresh);
        toast('Repository deleted.', 'info');
      } catch (err) {
        toast(err.message, 'error');
      }
    }
  });

  // Capabilities, Router (J), Voice, Obsidian & Customization Drawer Events
  document.getElementById('closeCapabilitiesBtn')?.addEventListener('click', closeCapabilitiesDrawer);
  document.getElementById('capabilitiesOverlay')?.addEventListener('click', (e) => {
    if (e.target.id === 'capabilitiesOverlay') closeCapabilitiesDrawer();
  });
  document.getElementById('capTabs')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-cap-tab]');
    if (!btn) return;
    openCapabilitiesDrawer(btn.dataset.capTab);
  });

  const capBody = document.getElementById('capabilitiesBody');
  capBody?.addEventListener('click', async (e) => {
    if (e.target.id === 'capOpenOjStudioBtn') {
      closeCapabilitiesDrawer();
      ojStudio.open('core');
      return;
    }
    if (e.target.id === 'capTestAsmossBtn') {
      try {
        const res = await api('/api/router/dispatch', 'POST', {
          prompt: 'Run ASMOSS local diagnostic check',
          target: 'asmoss',
        });
        ui.lastOutputText = res.result?.output || '';
        ui.lastOutputBot = 'asmoss';
        applyServerState(res.state);
        toast(`ASMOSS responded via ${res.result?.transport} (${res.result?.latencyMs || 0}ms).`, 'good');
      } catch (err) {
        toast(err.message, 'error');
      }
      return;
    }
    if (e.target.id === 'capTestSpeakBtn') {
      await speakText('SHADOW OS voice model online.');
      return;
    }
    if (e.target.id === 'capConnectLiveVoiceBtn') {
      await toggleOpenAiLiveVoice();
      return;
    }
    if (e.target.id === 'capScanObsidianBtn' || e.target.id === 'capObsidianSearchBtn') {
      const inp = document.getElementById('capObsidianSearchInput');
      ui.obsidianQuery = inp ? inp.value.trim() : '';
      await refreshObsidianNotes();
      return;
    }
    if (e.target.id === 'capSaveLastObsidianBtn') {
      const text = ui.lastOutputText || 'SHADOW OS manual checkpoint note.';
      try {
        const res = await api('/api/obsidian/save', 'POST', {
          title: `SHADOW-${new Date().toISOString().slice(0, 10)}`,
          append: true,
          tags: ['shadow-os', ui.lastOutputBot || 'note'],
          content: `### ${(ui.lastOutputBot || 'SHADOW').toUpperCase()}\n${text}`,
        });
        toast(`Saved to Obsidian: ${res.path}`, 'good');
        await refreshObsidianNotes();
      } catch (err) {
        toast(err.message, 'error');
      }
      return;
    }
    if (e.target.id === 'capResetDefaultsBtn') {
      try {
        const res = await api('/api/capabilities/reset', 'POST', {});
        applyServerState(res.state);
        renderCapabilitiesBody();
        toast('OS capabilities reset to defaults.', 'info');
      } catch (err) {
        toast(err.message, 'error');
      }
      return;
    }
    const readBtn = e.target.closest('[data-obs-read]');
    if (readBtn) {
      try {
        const note = await api(`/api/obsidian/note?path=${encodeURIComponent(readBtn.dataset.obsRead)}`);
        ui.obsidianPreview = `# ${note.name}\n\n${note.content}`;
        const box = document.getElementById('capObsidianPreviewBox');
        if (box) {
          box.classList.remove('hidden');
          box.textContent = ui.obsidianPreview;
        }
      } catch (err) {
        toast(err.message, 'error');
      }
      return;
    }
    const attachBtn = e.target.closest('[data-obs-attach]');
    if (attachBtn) {
      ui.attachedObsidianNote = {
        path: attachBtn.dataset.obsAttach,
        name: attachBtn.dataset.obsName || attachBtn.dataset.obsAttach,
      };
      applyCustomization();
      closeCapabilitiesDrawer();
      toast(`Attached Obsidian note: ${ui.attachedObsidianNote.name}`, 'good');
      document.getElementById('cmdPromptInput')?.focus();
    }
  });

  capBody?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    try {
      if (e.target.id === 'capBackendsForm') {
        const patch = {
          backends: {
            claudeCode: {
              enabled: fd.has('ccEnabled'),
              preferCli: fd.has('ccPreferCli'),
              model: String(fd.get('ccModel') || '').trim(),
              permissionMode: String(fd.get('ccPermissionMode') || 'default'),
            },
            cortex: {
              enabled: fd.has('cxEnabled'),
              fallbackToOllama: fd.has('cxFallbackOllama'),
              endpoint: String(fd.get('cxEndpoint') || '').trim(),
              model: String(fd.get('cxModel') || '').trim(),
            },
          },
          localModel: {
            modelId: String(fd.get('lmModelId') || 'asmoss').trim(),
            provider: String(fd.get('lmProvider') || 'cortex'),
            temperature: Number(fd.get('lmTemperature') ?? 0.2),
            maxTokens: Number(fd.get('lmMaxTokens') ?? 4096),
            systemInstructions: String(fd.get('lmSystem') ?? ''),
          },
          openjarvis: {
            enabled: fd.has('ojEnabled'),
            autoStartDaemon: fd.has('ojAutoStart'),
            useForSpeech: fd.has('ojUseSpeech'),
            useForMemory: fd.has('ojUseSpeech'),
            endpoint: String(fd.get('ojEndpoint') || 'http://127.0.0.1:8000').trim(),
            defaultAgent: String(fd.get('ojDefaultAgent') || 'simple'),
          },
        };
        const cxKey = String(fd.get('cortexApiKey') || '').trim();
        if (cxKey) patch.cortexApiKey = cxKey;
        const res = await api('/api/capabilities', 'PATCH', patch);
        applyServerState(res.state);
        renderCapabilitiesBody();
        toast('Backends & ASMOSS settings saved.', 'good');
      } else if (e.target.id === 'capRouterForm') {
        let rules;
        try {
          rules = JSON.parse(String(fd.get('rRulesJson') || '[]'));
        } catch {
          toast('Invalid JSON in Custom Routing Rules.', 'error');
          return;
        }
        const fallbackChain = String(fd.get('rFallback') || '')
          .split(',')
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean);
        const res = await api('/api/capabilities', 'PATCH', {
          router: {
            enabled: fd.has('rEnabled'),
            preferLocalAsmoss: fd.has('rPreferAsmoss'),
            autoEscalateCodeToClaude: fd.has('rAutoClaude'),
            policy: String(fd.get('rPolicy') || 'cost-saver'),
            fallbackChain,
            rules,
          },
        });
        applyServerState(res.state);
        renderCapabilitiesBody();
        toast('J Model Router saved.', 'good');
      } else if (e.target.id === 'capVoiceForm') {
        const patch = {
          voice: {
            activeEngine: String(fd.get('vEngine') || 'local'),
            autoSpeakResponses: fd.get('vAutoSpeak') === 'true',
            local: {
              sttMode: String(fd.get('vLocalSttMode') || 'browser-speech'),
              ttsMode: String(fd.get('vLocalTtsMode') || 'browser-synthesis'),
              sttEndpoint: String(fd.get('vLocalSttEp') || '').trim(),
              ttsEndpoint: String(fd.get('vLocalTtsEp') || '').trim(),
              rate: Number(fd.get('vLocalRate') ?? 1.0),
            },
            openaiLive: {
              model: String(fd.get('vOaiModel') || 'gpt-4o-realtime-preview').trim(),
              voice: String(fd.get('vOaiVoice') || 'verse'),
              instructions: String(fd.get('vOaiInstr') ?? ''),
            },
          },
        };
        const oaiKey = String(fd.get('openaiVoiceApiKey') || '').trim();
        if (oaiKey) patch.openaiVoiceApiKey = oaiKey;
        const res = await api('/api/capabilities', 'PATCH', patch);
        applyServerState(res.state);
        renderCapabilitiesBody();
        toast('Voice settings saved.', 'good');
      } else if (e.target.id === 'capObsidianForm') {
        const res = await api('/api/capabilities', 'PATCH', {
          obsidian: {
            enabled: fd.has('obsEnabled'),
            autoSaveOutputs: fd.has('obsAutoSave'),
            vaultPath: String(fd.get('obsVaultPath') || '').trim(),
            outputFolder: String(fd.get('obsFolder') || 'SHADOW-OS').trim(),
          },
        });
        applyServerState(res.state);
        renderCapabilitiesBody();
        await refreshObsidianNotes();
        toast('Obsidian vault settings saved.', 'good');
      } else if (e.target.id === 'capCustomizeForm') {
        const res = await api('/api/capabilities', 'PATCH', {
          customization: {
            operatorName: String(fd.get('custOperator') || 'SHADOW').trim(),
            defaultTarget: String(fd.get('custDefaultTarget') || 'j'),
            accentTheme: String(fd.get('custTheme') || 'ember'),
            autoHideSidePanels: fd.get('custAutoHide') === 'true',
            systemPromptPrefix: String(fd.get('custPrefix') ?? ''),
          },
        });
        applyServerState(res.state);
        renderCapabilitiesBody();
        toast('OS customization saved.', 'good');
      }
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  // Escape closes active overlay; Cmd/Ctrl+\ toggles both side panels
  document.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === '\\') {
      e.preventDefault();
      toggleBothSidePanels();
      return;
    }
    if (e.key !== 'Escape') return;
    const oj = document.getElementById('openjarvisOverlay');
    const cap = document.getElementById('capabilitiesOverlay');
    const insp = document.getElementById('inspectorOverlay');
    const repo = document.getElementById('repoModalOverlay');
    if (oj && !oj.classList.contains('hidden')) {
      ojStudio.close();
    } else if (cap && !cap.classList.contains('hidden')) {
      closeCapabilitiesDrawer();
    } else if (insp && !insp.classList.contains('hidden')) {
      closeInspector();
    } else if (repo && !repo.classList.contains('hidden')) {
      closeRepoModal();
    }
  });
}

/* ============================================================================
   SSE & BOOTSTRAP
   ============================================================================ */
function connectSse() {
  if (ui.eventSource) {
    ui.eventSource.close();
  }
  const es = new EventSource('/api/events');
  ui.eventSource = es;

  es.addEventListener('open', () => {
    ui.sseConnected = true;
    updateZone1And3();
    updateCoreSvg();
  });

  es.addEventListener('error', () => {
    ui.sseConnected = false;
    updateZone1And3();
    updateCoreSvg();
  });

  es.addEventListener('state', (event) => {
    try {
      const next = JSON.parse(event.data);
      applyServerState(next);
    } catch {
      // ignore malformed SSE payload
    }
  });

  es.addEventListener('tick', (event) => {
    try {
      const payload = JSON.parse(event.data);
      if (ui.serverState) {
        if (payload.uptimeSec !== undefined) ui.serverState.system.uptimeSec = payload.uptimeSec;
        if (Array.isArray(payload.runs)) ui.serverState.runs = payload.runs;
        if (Array.isArray(payload.bots)) {
          ui.serverState.bots = payload.bots;
          ui.serverState.agents = payload.bots;
        }
        updateZone4();
        updateCoreSvg();
        updateZone6();
        updateZone7Ticks();
        if (ui.inspectorBotId) refreshInspectorLiveSections();
      }
    } catch {
      // ignore malformed tick
    }
  });

  es.addEventListener('bot_event', (event) => {
    try {
      const payload = JSON.parse(event.data);
      if (payload.bot && ui.serverState) {
        const list = ui.serverState.bots || [];
        const idx = list.findIndex((b) => b.id === payload.bot.id);
        if (idx >= 0) {
          list[idx] = payload.bot;
          ui.serverState.agents = list;
        }
        renderAllZones();
      }
    } catch {
      // ignore malformed bot_event
    }
  });
}

async function boot() {
  initCoreSvg();
  initCenterChatScroll();
  syncSidePanels();
  bindEvents();

  try {
    const initial = await api('/api/state');
    applyServerState(initial);
  } catch (err) {
    toast(`Initial state load failed: ${err.message}`, 'error');
  }

  connectSse();

  setInterval(() => {
    if (ui.serverState?.system) {
      ui.serverState.system.uptimeSec = (ui.serverState.system.uptimeSec || 0) + 1;
    }
    updateZone1And3();
    updateZone6();
    updateZone7Ticks();
  }, 1000);
}

boot();
