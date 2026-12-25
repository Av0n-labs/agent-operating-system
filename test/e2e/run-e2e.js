import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const TIER_FILES = {
  '1': 'tier1-features.test.js',
  '2': 'tier2-boundaries.test.js',
  '3': 'tier3-combinations.test.js',
  '4': 'tier4-scenarios.test.js',
};

export const SELF_TEST_FILE = 'harness.self.test.js';

export function printUsage(stream = process.stdout) {
  stream.write(
    [
      'Usage: node test/e2e/run-e2e.js [options]',
      '',
      'Options:',
      '  --tier <1|2|3|4|all>   Run a specific tier or all 4 tiers (default: all)',
      '  --self-test            Run E2E harness & runner self-tests',
      '  --dry-run              Validate syntax (node --check) and count tests without executing',
      '  -h, --help             Show this help message',
      '',
    ].join('\n')
  );
}

export function parseCliArgs(argv = []) {
  const result = {
    tier: null,
    selfTest: false,
    dryRun: false,
    help: false,
    error: null,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      result.help = true;
      continue;
    }
    if (arg === '--self-test') {
      result.selfTest = true;
      continue;
    }
    if (arg === '--dry-run') {
      result.dryRun = true;
      continue;
    }
    if (arg === '--tier' || arg.startsWith('--tier=')) {
      let value;
      if (arg === '--tier') {
        if (i + 1 >= argv.length) {
          result.error = 'Missing value for --tier. Expected one of: 1, 2, 3, 4, all.';
          return result;
        }
        value = argv[++i];
      } else {
        value = arg.slice('--tier='.length);
      }
      if (!['1', '2', '3', '4', 'all'].includes(value)) {
        result.error = `Invalid --tier value "${value}". Valid values are: 1, 2, 3, 4, all.`;
        return result;
      }
      result.tier = value;
      continue;
    }
    result.error = `Unknown CLI flag "${arg}".`;
    return result;
  }

  if (result.selfTest && result.tier !== null) {
    result.error = 'Cannot combine --self-test with --tier.';
    return result;
  }

  return result;
}

export function resolveTargetFiles(options, e2eDir = __dirname) {
  let names;
  if (options.selfTest) {
    names = [SELF_TEST_FILE];
  } else if (options.tier && options.tier !== 'all') {
    names = [TIER_FILES[options.tier]];
  } else {
    names = [TIER_FILES['1'], TIER_FILES['2'], TIER_FILES['3'], TIER_FILES['4']];
  }

  const allTargets = names.map((name) => path.resolve(e2eDir, name));
  const files = [];
  const missing = [];
  for (const absPath of allTargets) {
    if (fs.existsSync(absPath)) {
      files.push(absPath);
    } else {
      missing.push(absPath);
    }
  }
  return { files, missing, allTargets };
}

export function collectJsFiles(dir) {
  const found = [];
  if (!fs.existsSync(dir)) return found;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      found.push(...collectJsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      found.push(full);
    }
  }
  return found;
}

export function countTestsInFile(filePath) {
  const content = fs.readFileSync(filePath, 'utf8');
  const matches = content.match(/^[ \t]*(?:await[ \t]+)?(?:test|it)\s*\(/gm);
  return matches ? matches.length : 0;
}

export function runSyntaxChecks(e2eDir = __dirname) {
  const jsFiles = collectJsFiles(e2eDir);
  const failures = [];
  for (const file of jsFiles) {
    const check = spawnSync(process.execPath, ['--check', file], {
      encoding: 'utf8',
    });
    if (check.status !== 0) {
      failures.push({
        file,
        stderr: check.stderr || check.stdout || `node --check exited with ${check.status}`,
      });
    }
  }
  return { checkedCount: jsFiles.length, files: jsFiles, failures };
}

export async function runE2e(argv = process.argv.slice(2), { e2eDir = __dirname, stdout = process.stdout, stderr = process.stderr } = {}) {
  const options = parseCliArgs(argv);
  if (options.error) {
    stderr.write(`Error: ${options.error}\n`);
    printUsage(stderr);
    return 2;
  }
  if (options.help) {
    printUsage(stdout);
    return 0;
  }

  const { files, missing } = resolveTargetFiles(options, e2eDir);

  if (options.dryRun) {
    const syntax = runSyntaxChecks(e2eDir);
    if (syntax.failures.length > 0) {
      for (const fail of syntax.failures) {
        stderr.write(`Syntax check failed: ${fail.file}\n${fail.stderr}\n`);
      }
      return 1;
    }
    if (missing.length > 0) {
      for (const m of missing) {
        stderr.write(`Missing target test file: ${m}\n`);
      }
      return 1;
    }

    let totalTests = 0;
    stdout.write(`SHADOW OS E2E Dry-Run (${syntax.checkedCount} JS files passed node --check)\n`);
    for (const file of files) {
      const count = countTestsInFile(file);
      totalTests += count;
      stdout.write(`  - ${path.relative(e2eDir, file)}: ${count} tests\n`);
    }
    stdout.write(`Total target tests: ${totalTests}\n`);
    return 0;
  }

  if (missing.length > 0) {
    for (const m of missing) {
      stderr.write(`Missing target test file: ${m}\n`);
    }
    return 1;
  }

  return new Promise((resolve) => {
    const childEnv = { ...process.env };
    delete childEnv.NODE_TEST_CONTEXT;
    const useInherit = stdout === process.stdout && stderr === process.stderr;
    const child = spawn(process.execPath, ['--test', ...files], {
      stdio: useInherit ? 'inherit' : ['ignore', 'pipe', 'pipe'],
      env: childEnv,
    });
    if (!useInherit) {
      child.stdout?.on('data', (chunk) => stdout.write(chunk));
      child.stderr?.on('data', (chunk) => stderr.write(chunk));
    }
    child.on('error', (err) => {
      stderr.write(`Failed to launch node --test: ${err.message}\n`);
      resolve(1);
    });
    child.on('exit', (code, signal) => {
      if (typeof code === 'number') {
        resolve(code);
      } else {
        stderr.write(`Test runner terminated by signal ${signal}\n`);
        resolve(1);
      }
    });
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const exitCode = await runE2e(process.argv.slice(2));
  process.exitCode = exitCode;
}
