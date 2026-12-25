import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

/**
 * Expand leading `~` to the current user's home directory.
 */
export function expandHome(rawPath) {
  const str = String(rawPath || '').trim();
  if (!str) return '';
  if (str === '~') return os.homedir();
  if (str.startsWith('~/') || str.startsWith('~\\')) {
    return path.join(os.homedir(), str.slice(2));
  }
  return str;
}

/**
 * Safely resolve a relative path inside a root directory, rejecting traversal or NUL bytes.
 */
export function safeResolveWithinVault(vaultRoot, relativePath = '') {
  const rootResolved = path.resolve(expandHome(vaultRoot));
  const rawRel = String(relativePath || '').replace(/\0/g, '').replace(/^[/\\]+/, '');
  if (rawRel.split(/[/\\]/).some((seg) => seg === '..')) {
    throw Object.assign(new Error('Invalid Obsidian note path (traversal rejected).'), { statusCode: 400 });
  }
  const target = path.resolve(rootResolved, rawRel);
  if (target !== rootResolved && !target.startsWith(rootResolved + path.sep)) {
    throw Object.assign(new Error('Obsidian note path escapes configured vault.'), { statusCode: 400 });
  }
  return { rootResolved, target };
}

/**
 * Recursively scan markdown notes inside an Obsidian vault (capped for responsiveness).
 */
export function scanObsidianVault(vaultPath, { query = '', limit = 40 } = {}) {
  const expanded = expandHome(vaultPath);
  if (!expanded) {
    return { ok: false, exists: false, vaultPath: '', notes: [], error: 'Obsidian vault path is not configured.' };
  }
  const resolvedRoot = path.resolve(expanded);
  if (!fs.existsSync(resolvedRoot) || !fs.statSync(resolvedRoot).isDirectory()) {
    return {
      ok: false,
      exists: false,
      vaultPath: resolvedRoot,
      notes: [],
      error: `Vault directory not found: ${resolvedRoot}`,
    };
  }

  const q = String(query || '').trim().toLowerCase();
  const maxNotes = Math.max(1, Math.min(Number(limit) || 40, 200));
  const notes = [];
  const stack = [resolvedRoot];

  while (stack.length > 0 && notes.length < maxNotes * 3) {
    const dir = stack.pop();
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules' && entry.name !== '.obsidian' && entry.name !== '.trash') {
          stack.push(full);
        }
      } else if (entry.isFile() && /\.(md|markdown)$/i.test(entry.name)) {
        const rel = path.relative(resolvedRoot, full);
        let stat;
        try {
          stat = fs.statSync(full);
        } catch {
          continue;
        }
        let preview = '';
        let matchText = rel.toLowerCase();
        try {
          const content = fs.readFileSync(full, 'utf8').slice(0, 2000);
          preview = content.replace(/^---[\s\S]*?---\s*/m, '').replace(/\s+/g, ' ').trim().slice(0, 140);
          if (q) matchText += '\n' + content.toLowerCase();
        } catch {
          // ignore unreadable note snippet
        }
        if (!q || matchText.includes(q)) {
          notes.push({
            path: rel,
            name: entry.name.replace(/\.(md|markdown)$/i, ''),
            size: stat.size,
            updatedAt: stat.mtime.toISOString(),
            preview,
          });
        }
      }
    }
  }

  notes.sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
  return {
    ok: true,
    exists: true,
    vaultPath: resolvedRoot,
    vaultName: path.basename(resolvedRoot),
    totalFound: notes.length,
    notes: notes.slice(0, maxNotes),
  };
}

/**
 * Read a single markdown note inside the Obsidian vault.
 */
export function readObsidianNote(vaultPath, noteRelPath) {
  if (!vaultPath || !String(vaultPath).trim()) {
    throw Object.assign(new Error('Obsidian vault path is not configured.'), { statusCode: 400 });
  }
  if (!noteRelPath || typeof noteRelPath !== 'string') {
    throw Object.assign(new Error('Note path is required.'), { statusCode: 400 });
  }
  const { rootResolved, target } = safeResolveWithinVault(vaultPath, noteRelPath);
  if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
    throw Object.assign(new Error(`Obsidian note not found: ${noteRelPath}`), { statusCode: 404 });
  }
  const content = fs.readFileSync(target, 'utf8');
  return {
    path: path.relative(rootResolved, target),
    name: path.basename(target).replace(/\.(md|markdown)$/i, ''),
    vaultName: path.basename(rootResolved),
    content,
  };
}

/**
 * Write or append a markdown note into the configured Obsidian vault.
 */
export function saveObsidianNote(
  vaultPath,
  { folder = 'SHADOW-OS', title = '', content = '', append = false, tags = ['shadow-os'] } = {}
) {
  if (!vaultPath || !String(vaultPath).trim()) {
    throw Object.assign(new Error('Obsidian vault path is not configured.'), { statusCode: 400 });
  }
  if (typeof content !== 'string' || !content.trim()) {
    throw Object.assign(new Error('Note content must be a non-empty string.'), { statusCode: 400 });
  }

  const expandedRoot = path.resolve(expandHome(vaultPath));
  if (!fs.existsSync(expandedRoot)) {
    fs.mkdirSync(expandedRoot, { recursive: true });
  }

  const cleanFolder = String(folder || 'SHADOW-OS').replace(/\0/g, '').replace(/^[/\\]+/, '').trim();
  const safeBase = String(title || `SHADOW-${new Date().toISOString().slice(0, 10)}`)
    .replace(/[\\/:*?"<>|]/g, '-')
    .replace(/\.\./g, '-')
    .trim() || `SHADOW-${Date.now()}`;
  const fileName = /\.(md|markdown)$/i.test(safeBase) ? safeBase : `${safeBase}.md`;
  const relPath = cleanFolder ? path.join(cleanFolder, fileName) : fileName;

  const { rootResolved, target } = safeResolveWithinVault(expandedRoot, relPath);
  fs.mkdirSync(path.dirname(target), { recursive: true });

  const nowIso = new Date().toISOString();
  const tagList = Array.isArray(tags) && tags.length > 0 ? tags : ['shadow-os'];
  if (append && fs.existsSync(target)) {
    const addition = `\n\n---\n_Updated ${nowIso}_\n\n${content.trim()}\n`;
    fs.appendFileSync(target, addition, 'utf8');
  } else {
    const frontmatter = [
      '---',
      `created: ${nowIso}`,
      `source: SHADOW OS`,
      `tags: [${tagList.map((t) => String(t).trim()).filter(Boolean).join(', ')}]`,
      '---',
      '',
    ].join('\n');
    const body = content.trim().startsWith('---') ? `${content.trim()}\n` : `${frontmatter}${content.trim()}\n`;
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, body, 'utf8');
    fs.renameSync(tmp, target);
  }

  const rel = path.relative(rootResolved, target);
  const vaultName = path.basename(rootResolved);
  return {
    ok: true,
    path: rel,
    fullPath: target,
    vaultName,
    obsidianUri: `obsidian://open?vault=${encodeURIComponent(vaultName)}&file=${encodeURIComponent(rel.replace(/\.md$/i, ''))}`,
    updatedAt: nowIso,
  };
}
