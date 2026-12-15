/**
 * Glint-Capture CLI invocation.
 *
 * Prefer the globally activated `glint` command; if it is not runnable (spawn
 * error) or exits non-zero, fall back to `dart run <Capture>/bin/glint.dart`.
 * Spawn errors used to escape as ENOENT and skip this fallback, and on Windows
 * both `glint` and `dart` are .bat shims that need cmd.exe (`runCli` handles it).
 */
import path from 'node:path';
import { runCli } from './run.js';

export function buildDartRunArgs(stepArgs, captureRoot) {
  return ['run', path.join(captureRoot, 'bin', 'glint.dart'), ...stepArgs];
}

/**
 * @returns {Promise<{ result: {code:number|null, stdout:string, stderr:string},
 *   via: 'glint'|'dart run', attempts: Array<object> }>}
 * Non-spawn failures (timeouts, unexpected errors) are re-thrown so a hung
 * capture is not executed twice.
 */
export async function runCaptureCommand(
  stepArgs,
  { cwd, captureRoot, runCli: exec = runCli } = {},
) {
  const attempts = [];
  let primary = null;

  try {
    primary = await exec('glint', stepArgs, { cwd });
  } catch (err) {
    if (err?.code !== 'ENOENT' && err?.code !== 'EINVAL') throw err;
    attempts.push({ via: 'glint', error: String(err?.message || err) });
  }

  if (primary) {
    if (primary.code === 0) return { result: primary, via: 'glint', attempts };
    attempts.push({ via: 'glint', code: primary.code, stderr: primary.stderr.slice(-1000) });
  }

  let result;
  try {
    result = await exec('dart', buildDartRunArgs(stepArgs, captureRoot), { cwd });
  } catch (err) {
    if (err?.code !== 'ENOENT' && err?.code !== 'EINVAL') throw err;
    attempts.push({ via: 'dart run', error: String(err?.message || err) });
    result = { code: 1, stdout: '', stderr: String(err?.message || err) };
  }
  return { result, via: 'dart run', attempts };
}
