/**
 * Child-process helpers shared by the MCP tool handlers.
 */
import { spawn } from 'node:child_process';

export const DEFAULT_TIMEOUT_MS = 120_000;

/**
 * Spawn a command and collect stdout/stderr.
 * Resolves `{ code, signal, stdout, stderr }` for any exit (including non-zero);
 * rejects only on spawn failure or timeout.
 */
export function run(cmd, args, opts = {}) {
  const timeout = opts.timeout ?? DEFAULT_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer;
    let stdout = '';
    let stderr = '';

    const finish = (settle, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      settle(value);
    };

    let child;
    try {
      child = spawn(cmd, args, {
        cwd: opts.cwd,
        env: { ...process.env, ...opts.env },
        shell: false,
        windowsHide: true,
        windowsVerbatimArguments: Boolean(opts.windowsVerbatimArguments),
      });
    } catch (err) {
      reject(err);
      return;
    }

    child.stdout?.on('data', (d) => { stdout += d.toString(); });
    child.stderr?.on('data', (d) => { stderr += d.toString(); });

    child.on('error', (err) => finish(reject, err));

    timer = setTimeout(() => {
      child.kill('SIGTERM');
      const err = new Error(`Process timed out after ${timeout}ms: ${cmd} ${args.join(' ')}`);
      err.code = 'timeout';
      finish(reject, err);
    }, timeout);

    child.on('close', (code, signal) => finish(resolve, { code, signal, stdout, stderr }));
  });
}

export function buildBridgeAgentArgs(stepArgs, serial) {
  return [
    '-m',
    'bridge.agent',
    ...(serial ? ['--serial', serial] : []),
    ...stepArgs,
  ];
}

const CMD_SPECIAL_CHARS = /[\s&()^|<>;,"]/;

/** Quote one argument for a cmd.exe command line (Windows only). */
export function quoteForWindowsCmd(arg) {
  const value = String(arg ?? '');
  if (value === '') return '""';
  if (!CMD_SPECIAL_CHARS.test(value)) return value;
  return `"${value.replace(/"/g, '\\"')}"`;
}

/**
 * Build a cmd.exe invocation for a Windows batch shim (`glint.bat`,
 * `dart.bat`, ...). Node cannot spawn .bat/.cmd with shell:false, and
 * shell:true concatenates args without escaping, so the command line is
 * quoted here and passed with windowsVerbatimArguments.
 */
export function buildWindowsCmdInvocation(
  cmd,
  args,
  { comspec = process.env.ComSpec || 'cmd.exe' } = {},
) {
  const line = [cmd, ...args].map(quoteForWindowsCmd).join(' ');
  return {
    command: comspec,
    args: ['/d', '/s', '/c', `"${line}"`],
    windowsVerbatimArguments: true,
  };
}

/** Node reports ENOENT/EINVAL when asked to exec a .bat/.cmd shim on Windows. */
export function isWindowsBatchSpawnError(err, platform = process.platform) {
  return platform === 'win32' && (err?.code === 'ENOENT' || err?.code === 'EINVAL');
}

/**
 * Run a CLI command as-is on macOS/Linux. On Windows, retry batch shims via
 * cmd.exe (needed for `glint` and `dart`, which ship as .bat files).
 */
export async function runCli(
  cmd,
  args,
  opts = {},
  { runImpl = run, platform = process.platform, env = process.env } = {},
) {
  try {
    return await runImpl(cmd, args, opts);
  } catch (err) {
    if (!isWindowsBatchSpawnError(err, platform)) throw err;
    const invocation = buildWindowsCmdInvocation(cmd, args, {
      comspec: env.ComSpec || env.COMSPEC || 'cmd.exe',
    });
    return runImpl(invocation.command, invocation.args, {
      ...opts,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
    });
  }
}
