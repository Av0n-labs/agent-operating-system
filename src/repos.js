import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/**
 * Normalize and validate a repository source input.
 * Supports:
 *   - GitHub shorthand: `owner/repo`
 *   - HTTPS GitHub URL: `https://github.com/owner/repo(.git)`
 *   - Local/test `file://` URL or absolute path to an existing git directory
 */
export function normalizeRepoInput(rawInput) {
  const input = String(rawInput || '').trim();
  if (!input) {
    throw new Error('Repository URL or owner/repo is required.');
  }

  // GitHub shorthand: owner/repo
  const shorthandMatch = input.match(/^([a-zA-Z0-9_.-]+)\/([a-zA-Z0-9_.-]+?)(?:\.git)?$/);
  if (shorthandMatch) {
    const [, owner, repo] = shorthandMatch;
    if (owner === '.' || owner === '..' || repo === '.' || repo === '..') {
      throw new Error('Invalid GitHub repository owner or name.');
    }
    return {
      cloneUrl: `https://github.com/${owner}/${repo}.git`,
      displayName: `${owner}/${repo}`,
      slug: `${owner}__${repo}`.toLowerCase().replace(/[^a-z0-9_-]/g, '-'),
      sourceType: 'github',
    };
  }

  // HTTPS URL
  if (input.startsWith('https://')) {
    let parsed;
    try {
      parsed = new URL(input);
    } catch {
      throw new Error('Invalid HTTPS repository URL.');
    }
    if (parsed.hostname !== 'github.com' && parsed.hostname !== 'www.github.com') {
      throw new Error('Only github.com HTTPS URLs or owner/repo shorthands are allowed.');
    }
    const parts = parsed.pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/, '').split('/');
    if (parts.length < 2 || !parts[0] || !parts[1]) {
      throw new Error('GitHub URL must include owner and repository name.');
    }
    const [owner, repo] = parts;
    if (owner === '.' || owner === '..' || repo === '.' || repo === '..') {
      throw new Error('Invalid GitHub repository owner or name.');
    }
    return {
      cloneUrl: `https://github.com/${owner}/${repo}.git`,
      displayName: `${owner}/${repo}`,
      slug: `${owner}__${repo}`.toLowerCase().replace(/[^a-z0-9_-]/g, '-'),
      sourceType: 'github',
    };
  }

  // file:// URL (useful for local git repositories & automated tests)
  if (input.startsWith('file://')) {
    const localPath = new URL(input).pathname;
    const baseName = path.basename(localPath).replace(/\.git$/, '') || 'local-repo';
    return {
      cloneUrl: input,
      displayName: `local/${baseName}`,
      slug: `local__${baseName}`.toLowerCase().replace(/[^a-z0-9_-]/g, '-'),
      sourceType: 'local',
    };
  }

  throw new Error('Unsupported repository format. Use owner/repo or https://github.com/owner/repo.');
}

/**
 * Inspect a cloned repository directory for git status, tech stack,
 * agent instructions, MCP config, workflows, and runnable scripts.
 */
export async function scanRepository(repoPath) {
  const exists = fs.existsSync(repoPath);
  if (!exists) {
    return { exists: false };
  }

  let branch = 'main';
  let lastCommit = null;
  try {
    const { stdout: branchOut } = await execFileAsync('git', ['-C', repoPath, 'rev-parse', '--abbrev-ref', 'HEAD']);
    branch = branchOut.trim() || 'main';
    const { stdout: logOut } = await execFileAsync('git', ['-C', repoPath, 'log', '-1', '--pretty=format:%h|%s|%cr']);
    const [hash, message, relativeTime] = logOut.trim().split('|');
    if (hash) {
      lastCommit = { hash, message, relativeTime };
    }
  } catch {
    // Non-fatal if repo has no commits yet
  }

  const entries = fs.readdirSync(repoPath, { withFileTypes: true });
  const topLevelFiles = entries.map((e) => e.name).filter((n) => n !== '.git');

  // Count files (bounded walk up to 500 entries for responsiveness)
  let fileCount = 0;
  const languages = new Set();
  const stack = new Set();

  const walk = (dir, depth = 0) => {
    if (depth > 4 || fileCount > 500) return;
    let dirEntries = [];
    try {
      dirEntries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of dirEntries) {
      if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === '.venv') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else {
        fileCount += 1;
        const ext = path.extname(entry.name).toLowerCase();
        if (['.js', '.mjs', '.cjs'].includes(ext)) languages.add('JavaScript');
        if (['.ts', '.tsx'].includes(ext)) languages.add('TypeScript');
        if (ext === '.py') languages.add('Python');
        if (ext === '.go') languages.add('Go');
        if (ext === '.rs') languages.add('Rust');
        if (ext === '.html' || ext === '.css') languages.add('Web UI');
      }
    }
  };
  walk(repoPath);

  let packageScripts = {};
  let packageName = null;
  const pkgPath = path.join(repoPath, 'package.json');
  if (fs.existsSync(pkgPath)) {
    stack.add('Node.js');
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      packageName = pkg.name || null;
      packageScripts = pkg.scripts || {};
    } catch {
      // Ignore malformed package.json
    }
  }
  if (fs.existsSync(path.join(repoPath, 'pyproject.toml')) || fs.existsSync(path.join(repoPath, 'requirements.txt'))) {
    stack.add('Python');
  }

  // Detect AI agent / MCP / CI integrations inside the repo
  const workflowsDir = path.join(repoPath, '.github', 'workflows');
  const workflows = fs.existsSync(workflowsDir)
    ? fs.readdirSync(workflowsDir).filter((f) => f.endsWith('.yml') || f.endsWith('.yaml'))
    : [];

  let mcpConfig = null;
  const mcpPath = path.join(repoPath, '.mcp.json');
  if (fs.existsSync(mcpPath)) {
    try {
      mcpConfig = JSON.parse(fs.readFileSync(mcpPath, 'utf8'));
    } catch {
      mcpConfig = { raw: true };
    }
  }

  const agentDocs = [];
  for (const candidate of ['CLAUDE.md', 'AGENTS.md', 'GEMINI.md', 'README.md']) {
    if (fs.existsSync(path.join(repoPath, candidate))) {
      agentDocs.push(candidate);
    }
  }

  return {
    exists: true,
    branch,
    lastCommit,
    fileCount,
    topLevelFiles: topLevelFiles.slice(0, 20),
    languages: Array.from(languages),
    stack: Array.from(stack),
    packageName,
    packageScripts,
    workflows,
    mcpConfig,
    agentDocs,
    hasIndexHtml: fs.existsSync(path.join(repoPath, 'index.html')) || fs.existsSync(path.join(repoPath, 'public', 'index.html')),
  };
}

/**
 * Manages cloning, pulling, inspecting, and deleting multiple GitHub repositories
 * inside a unified managed workspace folder.
 */
export class RepoManager {
  constructor(reposRoot = path.resolve(process.cwd(), 'managed-repos')) {
    this.reposRoot = reposRoot;
    fs.mkdirSync(this.reposRoot, { recursive: true });
  }

  async cloneRepo(rawInput) {
    const normalized = normalizeRepoInput(rawInput);
    const id = `repo-${crypto.randomUUID().slice(0, 8)}`;
    let targetDir = path.join(this.reposRoot, normalized.slug);

    if (fs.existsSync(targetDir)) {
      targetDir = path.join(this.reposRoot, `${normalized.slug}-${id.slice(-4)}`);
    }

    const cloneArgs =
      normalized.sourceType === 'github'
        ? ['clone', '--depth', '1', normalized.cloneUrl, targetDir]
        : ['clone', normalized.cloneUrl, targetDir];

    await execFileAsync('git', cloneArgs, { timeout: 60000 });
    const scan = await scanRepository(targetDir);

    return {
      id,
      name: normalized.displayName,
      slug: path.basename(targetDir),
      cloneUrl: normalized.cloneUrl,
      sourceType: normalized.sourceType,
      localPath: targetDir,
      clonedAt: new Date().toISOString(),
      lastSyncedAt: new Date().toISOString(),
      status: 'ready',
      scan,
    };
  }

  async pullRepo(repo) {
    if (!repo?.localPath || !fs.existsSync(repo.localPath)) {
      throw new Error('Repository directory does not exist on disk.');
    }
    await execFileAsync('git', ['-C', repo.localPath, 'pull', '--ff-only'], { timeout: 30000 });
    const scan = await scanRepository(repo.localPath);
    return {
      ...repo,
      lastSyncedAt: new Date().toISOString(),
      scan,
    };
  }

  async refreshRepo(repo) {
    const scan = await scanRepository(repo.localPath);
    return {
      ...repo,
      status: scan.exists ? 'ready' : 'missing',
      scan,
    };
  }

  deleteRepoFiles(repo) {
    if (!repo?.localPath) return;
    const resolvedRoot = path.resolve(this.reposRoot);
    const resolvedTarget = path.resolve(repo.localPath);
    if (!resolvedTarget.startsWith(resolvedRoot + path.sep)) {
      throw new Error('Refusing to delete path outside managed-repos directory.');
    }
    if (fs.existsSync(resolvedTarget)) {
      fs.rmSync(resolvedTarget, { recursive: true, force: true });
    }
  }
}
