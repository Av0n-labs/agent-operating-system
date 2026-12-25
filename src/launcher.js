import fs from 'node:fs';
import path from 'node:path';

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Generates and manages one-click launchable SHADOW OS web apps produced by orchestrator runs
 * or linked from cloned repositories.
 */
export class AppLauncher {
  constructor(appsRoot = path.resolve(process.cwd(), 'generated-apps')) {
    this.appsRoot = appsRoot;
    fs.mkdirSync(this.appsRoot, { recursive: true });
  }

  getAppDir(runId) {
    const raw = String(runId ?? '');
    if (!raw || raw.includes('\0')) {
      throw new Error('Invalid run ID.');
    }
    const safeId = raw.replace(/[^a-zA-Z0-9_-]/g, '');
    if (!safeId || safeId !== raw) {
      throw new Error('Invalid run ID.');
    }
    return path.join(this.appsRoot, safeId);
  }

  /**
   * Generate a real, self-contained interactive web app artifact for a completed run
   * so Simple Mode's one-click "Launch App" button opens a working experience immediately.
   */
  generateRunApp({ run, repos = [] }) {
    const dir = this.getAppDir(run.id);
    fs.mkdirSync(dir, { recursive: true });

    const completedSteps = (run.steps || []).map((step) => `
      <li class="step-item">
        <span class="badge">${escapeHtml(step.assignedAgentId)}</span>
        <div>
          <strong>${escapeHtml(step.title)}</strong>
          <p>${escapeHtml(step.output || step.plainEnglish)}</p>
        </div>
      </li>`).join('\n');

    const repoCards = repos.length
      ? repos.map((r) => `
        <div class="repo-pill">
          <strong>${escapeHtml(r.name)}</strong>
          <span>${escapeHtml(r.scan?.branch || 'main')} · ${r.scan?.fileCount ?? 0} files</span>
        </div>`).join('\n')
      : '<div class="repo-pill"><strong>Unified Workspace</strong><span>Local generated app bundle</span></div>';

    const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(run.appName || run.goal)}</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #04080e;
      --card: #081828;
      --border: #0e4d6d;
      --text: #e2f6ff;
      --muted: #7cb3cc;
      --accent: #00d8ff;
      --good: #22ff88;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: radial-gradient(circle at top right, #0a253a, var(--bg) 58%);
      color: var(--text);
      min-height: 100vh;
      padding: 2rem;
    }
    .shell { max-width: 920px; margin: 0 auto; }
    .hero {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 18px;
      padding: 1.75rem;
      margin-bottom: 1.5rem;
    }
    .status-pill {
      display: inline-flex;
      align-items: center;
      gap: 0.45rem;
      background: rgba(34, 255, 136, 0.12);
      color: #66ffaa;
      border: 1px solid rgba(34, 255, 136, 0.35);
      border-radius: 999px;
      padding: 0.25rem 0.75rem;
      font-size: 0.85rem;
      font-weight: 600;
    }
    h1 { margin: 0.75rem 0 0.5rem; font-size: 1.75rem; }
    p { color: var(--muted); line-height: 1.55; }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 1rem; margin-bottom: 1.5rem; }
    .panel {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 1.25rem;
    }
    .repo-pill {
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding: 0.65rem 0.8rem;
      border-radius: 10px;
      background: rgba(255,255,255,0.03);
      border: 1px solid var(--border);
      margin-top: 0.5rem;
      font-size: 0.9rem;
    }
    .step-list { list-style: none; padding: 0; margin: 0; display: grid; gap: 0.75rem; }
    .step-item {
      display: flex;
      gap: 0.85rem;
      align-items: flex-start;
      padding: 0.85rem;
      border-radius: 12px;
      background: rgba(255,255,255,0.03);
      border: 1px solid var(--border);
    }
    .badge {
      background: rgba(0, 216, 255, 0.16);
      color: #8eeeff;
      border: 1px solid rgba(0, 216, 255, 0.45);
      border-radius: 8px;
      padding: 0.2rem 0.55rem;
      font-size: 0.75rem;
      font-weight: 600;
      white-space: nowrap;
    }
    .interactive-box { display: flex; gap: 0.6rem; margin-top: 0.75rem; }
    input {
      flex: 1;
      padding: 0.65rem 0.85rem;
      border-radius: 10px;
      border: 1px solid var(--border);
      background: #04080e;
      color: var(--text);
    }
    button {
      padding: 0.65rem 1rem;
      border-radius: 10px;
      border: none;
      background: var(--accent);
      color: #04101a;
      font-weight: 700;
      cursor: pointer;
    }
    .notes { margin-top: 0.75rem; display: grid; gap: 0.4rem; }
    .note-item {
      background: rgba(0, 216, 255, 0.08);
      border: 1px solid rgba(0, 216, 255, 0.28);
      border-radius: 8px;
      padding: 0.5rem 0.75rem;
      font-size: 0.9rem;
    }
  </style>
</head>
<body>
  <div class="shell">
    <div class="hero">
      <span class="status-pill">● Launched from SHADOW OS</span>
      <h1>${escapeHtml(run.goal)}</h1>
      <p>${escapeHtml(run.mediatorSummary || 'Built collaboratively by Claude, Muse, GPT, and Grok in SHADOW OS.')}</p>
    </div>

    <div class="grid">
      <div class="panel">
        <h3>Interactive Workspace Scratchpad</h3>
        <p>Test your launched app right away — add quick items or checks below.</p>
        <div class="interactive-box">
          <input id="itemInput" placeholder="Add an action item or note..." />
          <button id="addBtn">Add</button>
        </div>
        <div id="notes" class="notes"></div>
      </div>

      <div class="panel">
        <h3>Connected Repositories</h3>
        ${repoCards}
      </div>
    </div>

    <div class="panel">
      <h3>Completed SHADOW OS 4-Bot Steps</h3>
      <ul class="step-list">
        ${completedSteps}
      </ul>
    </div>
  </div>
  <script>
    const input = document.getElementById('itemInput');
    const btn = document.getElementById('addBtn');
    const notes = document.getElementById('notes');
    const storageKey = 'shadow_app_notes_${escapeHtml(run.id)}';
    const saved = JSON.parse(localStorage.getItem(storageKey) || '[]');
    function render() {
      notes.innerHTML = saved.map((text, idx) => '<div class="note-item">' + (idx + 1) + '. ' + text.replace(/</g, '&lt;') + '</div>').join('');
    }
    btn.addEventListener('click', () => {
      if (!input.value.trim()) return;
      saved.push(input.value.trim());
      localStorage.setItem(storageKey, JSON.stringify(saved));
      input.value = '';
      render();
    });
    render();
  </script>
</body>
</html>
`;

    fs.writeFileSync(path.join(dir, 'index.html'), html, 'utf8');
    return {
      runId: run.id,
      name: run.appName || `App: ${run.goal.slice(0, 42)}`,
      url: `/preview/${run.id}/`,
      status: 'stopped',
      generatedAt: new Date().toISOString(),
    };
  }

  resolvePreviewFile(runId, subPath = 'index.html') {
    const raw = String(runId ?? '');
    if (!raw || raw.includes('\0') || String(subPath ?? '').includes('\0')) {
      return null;
    }
    const safeId = raw.replace(/[^a-zA-Z0-9_-]/g, '');
    if (!safeId || safeId !== raw) {
      return null;
    }
    const appDir = path.resolve(this.getAppDir(safeId));
    const cleanSub = (subPath || 'index.html').replace(/^\/+/, '') || 'index.html';
    const fullPath = path.resolve(appDir, cleanSub);
    if (!fullPath.startsWith(appDir + path.sep) && fullPath !== path.join(appDir, 'index.html')) {
      return null;
    }
    if (fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
      return fullPath;
    }
    return null;
  }
}
