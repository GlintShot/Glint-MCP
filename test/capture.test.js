import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { buildDartRunArgs, runCaptureCommand } from '../src/capture.js';

const CAPTURE_ROOT = path.resolve('/capture');

test('buildDartRunArgs runs the Capture bin script with the original step args', () => {
  assert.deepEqual(buildDartRunArgs(['init'], CAPTURE_ROOT), [
    'run',
    path.join(CAPTURE_ROOT, 'bin', 'glint.dart'),
    'init',
  ]);
  assert.deepEqual(buildDartRunArgs(['discover', '--write', '--max', '8'], CAPTURE_ROOT), [
    'run',
    path.join(CAPTURE_ROOT, 'bin', 'glint.dart'),
    'discover',
    '--write',
    '--max',
    '8',
  ]);
});

test('runCaptureCommand uses glint on PATH when it succeeds', async () => {
  const calls = [];
  const { result, via, attempts } = await runCaptureCommand(['init'], {
    cwd: '/app',
    captureRoot: CAPTURE_ROOT,
    runCli: async (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      return { code: 0, stdout: 'ok', stderr: '' };
    },
  });
  assert.equal(via, 'glint');
  assert.deepEqual(attempts, []);
  assert.equal(result.stdout, 'ok');
  assert.deepEqual(calls, [{ cmd: 'glint', args: ['init'], opts: { cwd: '/app' } }]);
});

test('runCaptureCommand falls back to dart run when glint cannot be spawned', async () => {
  const calls = [];
  const { result, via, attempts } = await runCaptureCommand(['capture', '--auto'], {
    cwd: '/app',
    captureRoot: CAPTURE_ROOT,
    runCli: async (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      if (cmd === 'glint') throw Object.assign(new Error('spawn glint ENOENT'), { code: 'ENOENT' });
      return { code: 0, stdout: 'dart ok', stderr: '' };
    },
  });
  assert.equal(via, 'dart run');
  assert.equal(result.stdout, 'dart ok');
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0].via, 'glint');
  assert.match(attempts[0].error, /ENOENT/);
  assert.deepEqual(calls[1], {
    cmd: 'dart',
    args: buildDartRunArgs(['capture', '--auto'], CAPTURE_ROOT),
    opts: { cwd: '/app' },
  });
});

test('runCaptureCommand falls back to dart run when glint exits non-zero', async () => {
  const calls = [];
  const { result, via, attempts } = await runCaptureCommand(['discover', '--max', '8'], {
    cwd: '/app',
    captureRoot: CAPTURE_ROOT,
    runCli: async (cmd, args) => {
      calls.push({ cmd, args });
      if (cmd === 'glint') return { code: 1, stdout: '', stderr: "'glint' is not recognized" };
      return { code: 0, stdout: 'found 3 screens', stderr: '' };
    },
  });
  assert.equal(via, 'dart run');
  assert.equal(result.code, 0);
  assert.deepEqual(attempts, [
    { via: 'glint', code: 1, stderr: "'glint' is not recognized" },
  ]);
  assert.deepEqual(calls.map((c) => c.cmd), ['glint', 'dart']);
});

test('runCaptureCommand reports both failures instead of throwing when dart is missing', async () => {
  const { result, via, attempts } = await runCaptureCommand(['init'], {
    cwd: '/app',
    captureRoot: CAPTURE_ROOT,
    runCli: async (cmd) => {
      if (cmd === 'glint') return { code: 1, stdout: '', stderr: "not recognized" };
      throw Object.assign(new Error('spawn dart ENOENT'), { code: 'ENOENT' });
    },
  });
  assert.equal(via, 'dart run');
  assert.equal(result.code, 1);
  assert.match(result.stderr, /spawn dart ENOENT/);
  assert.equal(attempts.length, 2);
  assert.equal(attempts[1].via, 'dart run');
  assert.match(attempts[1].error, /ENOENT/);
});

test('runCaptureCommand does not rerun a timed-out or unexpectedly failed glint', async () => {
  let calls = 0;
  const runCli = async () => {
    calls += 1;
    throw Object.assign(new Error('Process timed out after 120000ms'), { code: 'timeout' });
  };
  await assert.rejects(
    runCaptureCommand(['capture'], { cwd: '/app', captureRoot: CAPTURE_ROOT, runCli }),
    /timed out/,
  );
  assert.equal(calls, 1);

  calls = 0;
  const denied = async () => {
    calls += 1;
    throw Object.assign(new Error('spawn EACCES'), { code: 'EACCES' });
  };
  await assert.rejects(
    runCaptureCommand(['capture'], { cwd: '/app', captureRoot: CAPTURE_ROOT, runCli: denied }),
    /EACCES/,
  );
  assert.equal(calls, 1);
});
