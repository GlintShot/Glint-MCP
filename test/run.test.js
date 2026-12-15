import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildBridgeAgentArgs,
  buildWindowsCmdInvocation,
  isWindowsBatchSpawnError,
  quoteForWindowsCmd,
  run,
  runCli,
} from '../src/run.js';

test('run resolves non-zero exits and captures stdout/stderr', async () => {
  const res = await run(process.execPath, [
    '-e',
    "process.stdout.write('hello'); process.stderr.write('oops'); process.exit(3);",
  ]);
  assert.equal(res.code, 3);
  assert.equal(res.stdout, 'hello');
  assert.equal(res.stderr, 'oops');
});

test('run rejects on spawn failure without waiting for the timeout', async () => {
  const started = Date.now();
  await assert.rejects(
    run('glint-command-that-does-not-exist-xyz', [], { timeout: 30_000 }),
    (err) => err.code === 'ENOENT',
  );
  assert.ok(Date.now() - started < 5000, 'spawn errors must reject promptly');
});

test('run rejects and kills on timeout', async () => {
  const started = Date.now();
  await assert.rejects(
    run(process.execPath, ['-e', 'setTimeout(() => {}, 10000);'], { timeout: 200 }),
    (err) => {
      assert.equal(err.code, 'timeout');
      assert.match(err.message, /Process timed out after 200ms/);
      return true;
    },
  );
  assert.ok(Date.now() - started < 5000);
});

test('buildBridgeAgentArgs keeps -m bridge.agent and puts --serial before the step', () => {
  assert.deepEqual(buildBridgeAgentArgs(['screenshot'], undefined), ['-m', 'bridge.agent', 'screenshot']);
  assert.deepEqual(
    buildBridgeAgentArgs(['pass', 'com.example.app', '--count', '5'], 'emulator-5554'),
    ['-m', 'bridge.agent', '--serial', 'emulator-5554', 'pass', 'com.example.app', '--count', '5'],
  );
  assert.deepEqual(buildBridgeAgentArgs(['back'], ''), ['-m', 'bridge.agent', 'back']);
});

test('quoteForWindowsCmd quotes only when needed', () => {
  assert.equal(quoteForWindowsCmd('glint'), 'glint');
  assert.equal(quoteForWindowsCmd('--max'), '--max');
  assert.equal(quoteForWindowsCmd(''), '""');
  assert.equal(quoteForWindowsCmd('C:\\Program Files\\Python\\python.exe'), '"C:\\Program Files\\Python\\python.exe"');
  assert.equal(quoteForWindowsCmd('a&b'), '"a&b"');
  assert.equal(quoteForWindowsCmd('x(1).png'), '"x(1).png"');
  assert.equal(quoteForWindowsCmd('say "hi"'), '"say \\"hi\\""');
});

test('buildWindowsCmdInvocation wraps the command for cmd.exe /s /c', () => {
  const inv = buildWindowsCmdInvocation('dart', ['run', 'C:\\My App\\glint.dart', 'init'], {
    comspec: 'C:\\Windows\\System32\\cmd.exe',
  });
  assert.equal(inv.command, 'C:\\Windows\\System32\\cmd.exe');
  assert.deepEqual(inv.args.slice(0, 3), ['/d', '/s', '/c']);
  assert.equal(
    inv.args[3],
    '"dart run "C:\\My App\\glint.dart" init"',
  );
  assert.equal(inv.windowsVerbatimArguments, true);
});

test('isWindowsBatchSpawnError only matches Windows batch shim failures', () => {
  assert.equal(isWindowsBatchSpawnError({ code: 'ENOENT' }, 'win32'), true);
  assert.equal(isWindowsBatchSpawnError({ code: 'EINVAL' }, 'win32'), true);
  assert.equal(isWindowsBatchSpawnError({ code: 'EACCES' }, 'win32'), false);
  assert.equal(isWindowsBatchSpawnError({ code: 'ENOENT' }, 'linux'), false);
  assert.equal(isWindowsBatchSpawnError(new Error('boom'), 'win32'), false);
});

test('runCli retries a Windows batch shim through cmd.exe', async () => {
  const calls = [];
  const runImpl = async (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    if (calls.length === 1) throw Object.assign(new Error('spawn glint ENOENT'), { code: 'ENOENT' });
    return { code: 0, stdout: 'ok', stderr: '' };
  };

  const res = await runCli('glint', ['init'], { cwd: 'C:\\app', timeout: 5000 }, {
    runImpl,
    platform: 'win32',
    env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
  });

  assert.deepEqual(res, { code: 0, stdout: 'ok', stderr: '' });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].cmd, 'glint');
  assert.equal(calls[1].cmd, 'C:\\Windows\\System32\\cmd.exe');
  assert.deepEqual(calls[1].args, ['/d', '/s', '/c', '"glint init"']);
  assert.equal(calls[1].opts.cwd, 'C:\\app');
  assert.equal(calls[1].opts.timeout, 5000);
  assert.equal(calls[1].opts.windowsVerbatimArguments, true);
});

test('runCli does not retry on POSIX or for non-batch errors', async () => {
  let calls = 0;
  const enoent = async () => {
    calls += 1;
    throw Object.assign(new Error('spawn missing ENOENT'), { code: 'ENOENT' });
  };
  await assert.rejects(runCli('missing', [], {}, { runImpl: enoent, platform: 'linux' }), /ENOENT/);
  assert.equal(calls, 1);

  calls = 0;
  const eacces = async () => {
    calls += 1;
    throw Object.assign(new Error('spawn denied'), { code: 'EACCES' });
  };
  await assert.rejects(runCli('denied', [], {}, { runImpl: eacces, platform: 'win32' }), /denied/);
  assert.equal(calls, 1);
});
