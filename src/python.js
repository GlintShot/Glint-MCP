/**
 * Cross-platform Python 3 discovery for Bridge tools.
 *
 * On Windows a `python3` App Execution Alias (Microsoft Store stub) can exist
 * on PATH while the real interpreter is `python`. PATH lookup therefore is not
 * enough: every candidate is probed by actually running a tiny Python 3 script.
 *
 * Resolution order:
 *   1. GLINT_PYTHON (explicit override - authoritative, no fallback)
 *   2. Windows: `python`, `python3`, `py`
 *      macOS/Linux: `python3`, `python`
 */
import { spawn } from 'node:child_process';

export const PYTHON_ENV_VAR = 'GLINT_PYTHON';

/** Exits 0 only for Python 3; prints its version for diagnostics. */
export const PYTHON_PROBE_CODE =
  'import sys; print(sys.version.split()[0]); raise SystemExit(0 if sys.version_info[0] == 3 else 1)';

const PROBE_TIMEOUT_MS = 5000;

const resolvedCache = new Map();

export function clearPythonCache() {
  resolvedCache.clear();
}

/** Candidate interpreters, most preferred first. */
export function pythonCandidates({ env = process.env, platform = process.platform } = {}) {
  const override = String(env?.[PYTHON_ENV_VAR] ?? '').trim();
  if (override) return [{ command: override, source: 'env' }];
  return platform === 'win32'
    ? [
        { command: 'python', source: 'default' },
        { command: 'python3', source: 'default' },
        { command: 'py', source: 'default' },
      ]
    : [
        { command: 'python3', source: 'default' },
        { command: 'python', source: 'default' },
      ];
}

/**
 * Run `command -c <probe>` and report whether it is a usable Python 3.
 * Never rejects; failures are returned so the caller can explain them.
 */
export function probePython(command, { spawnImpl = spawn, timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    let child;
    let timer;
    let stdout = '';
    let stderr = '';

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };

    try {
      child = spawnImpl(command, ['-c', PYTHON_PROBE_CODE], {
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true,
      });
    } catch (err) {
      finish({
        ok: false,
        command,
        reason: 'spawn_error',
        detail: String(err?.message || err),
      });
      return;
    }

    child.stdout?.on('data', (d) => { stdout += d.toString(); });
    child.stderr?.on('data', (d) => { stderr += d.toString(); });

    timer = setTimeout(() => {
      child.kill?.();
      finish({
        ok: false,
        command,
        reason: 'timeout',
        detail: `no response within ${timeoutMs}ms`,
      });
    }, timeoutMs);

    child.on('error', (err) => {
      finish({
        ok: false,
        command,
        reason: err?.code === 'ENOENT' ? 'not_found' : 'spawn_error',
        detail: String(err?.message || err),
      });
    });

    child.on('close', (code, signal) => {
      if (code === 0) {
        const version = stdout.trim().split(/\s+/)[0] || null;
        finish({ ok: true, command, version });
        return;
      }
      const detail =
        stderr.trim().split(/\r?\n/)[0] ||
        stdout.trim().split(/\r?\n/)[0] ||
        (signal ? `killed by ${signal}` : `exit code ${code}`);
      finish({
        ok: false,
        command,
        reason: code === 1 ? 'not_python3' : 'failed',
        detail,
        exitCode: code ?? null,
      });
    });
  });
}

/**
 * Resolve a working Python 3 interpreter to `{ command, source, version }`.
 * Successful lookups are cached (keyed by platform + override); failures are
 * not cached so installing Python while the server runs recovers on retry.
 * Throws an Error with `code = 'python_not_found'` when nothing works.
 */
export async function resolvePython({
  env = process.env,
  platform = process.platform,
  probe = probePython,
  cache = true,
} = {}) {
  const override = String(env?.[PYTHON_ENV_VAR] ?? '').trim();
  const cacheKey = `${platform}\u0000${override}`;
  if (cache && resolvedCache.has(cacheKey)) return resolvedCache.get(cacheKey);

  const failures = [];
  for (const candidate of pythonCandidates({ env, platform })) {
    const probed = await probe(candidate.command);
    if (probed.ok) {
      const resolved = {
        command: candidate.command,
        source: candidate.source,
        version: probed.version || null,
      };
      if (cache) resolvedCache.set(cacheKey, resolved);
      return resolved;
    }
    failures.push({
      command: candidate.command,
      reason: probed.reason || 'failed',
      detail: probed.detail || null,
    });
  }

  const tried = failures
    .map((f) => `- ${f.command}: ${f.reason}${f.detail ? ` (${f.detail})` : ''}`)
    .join('\n');
  const hint =
    platform === 'win32'
      ? 'Install Python 3 or set GLINT_PYTHON to the interpreter path (e.g. C:\\Python314\\python.exe).'
      : 'Install Python 3 or set GLINT_PYTHON to the interpreter path.';
  const message = override
    ? `${PYTHON_ENV_VAR} is set to "${override}", but it is not a working Python 3 interpreter:\n${tried}\n${hint}`
    : `No working Python 3 interpreter found. Tried:\n${tried}\n${hint}`;

  const err = new Error(message);
  err.code = 'python_not_found';
  err.candidates = failures;
  throw err;
}
