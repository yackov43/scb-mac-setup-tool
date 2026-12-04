import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { ensureSetupBridge } from '../scripts/setup-tool/setup-bridge.mjs';

const current = { mode: 'cli', toolVersion: '2.3.8' };
function world(sequence) {
  const calls = [];
  let last;
  const deps = {
    probe: async () => { if (sequence.length) last = sequence.shift(); return last; },
    shutdown: async () => calls.push('shutdown'), shutdownLegacy: async () => calls.push('legacy-shutdown'),
    retireWorkers: async () => calls.push('retire-workers'), pause: async () => {}, attempts: 3,
    spawn: (_file, args, options) => { calls.push({ args, options }); const child = new EventEmitter(); child.unref = () => {}; return child; },
  };
  return { calls, deps };
}
const ensure = w => ensureSetupBridge({ home: 'C:\\setup', exePath: 'C:\\setup\\SunoCoverBotSetup.exe', toolVersion: '2.3.8', deps: w.deps });

test('an existing CLI service is reused without a second worker', async () => {
  const w = world([current]); await ensure(w);
  assert.deepEqual(w.calls, ['retire-workers']);
});
test('an older installer cannot replace a newer compatible CLI service', async () => {
  const w = world([{ mode: 'cli', toolVersion: '2.3.9', protocol: 1 }]); await ensure(w);
  assert.deepEqual(w.calls, ['retire-workers']);
});
test('a recognized legacy service is stopped and the CLI replacement must become ready', async () => {
  const w = world([{ installed: true, hasExtensionDir: true, toolVersion: '2.3.6' }, null, null, current]);
  await ensure(w);
  assert.deepEqual(w.calls.slice(0, 2), ['legacy-shutdown', 'retire-workers']);
  assert.deepEqual(w.calls[2].args, ['--bridge']);
  assert.equal(w.calls[2].options.windowsHide, true);
});
test('a listener with an unknown identity is left alone and blocks setup', async () => {
  const w = world([{ installed: true, toolVersion: 'unknown' }]);
  await assert.rejects(ensure(w), /unknown_bridge_listener/);
  assert.deepEqual(w.calls, []);
});
test('an older HTTP service requires authenticated shutdown before replacement', async () => {
  const w = world([{ mode: 'cli', toolVersion: '2.3.7' }, null, current]);
  await ensure(w); assert.equal(w.calls[0], 'shutdown');
});

test('a new CLI keeps the compatible older service until its connection and operation finish', async () => {
  const w = world([{ mode: 'cli', protocol: 1, toolVersion: '2.3.7', busy: true }]);
  await ensure(w);
  assert.deepEqual(w.calls, ['retire-workers']);
});

test('a connection registered between status and shutdown is preserved', async () => {
  const w = world([{ mode: 'cli', protocol: 1, toolVersion: '2.3.7' }]);
  w.deps.shutdown = async () => { throw Error('bridge_busy'); };
  await ensure(w);
  assert.deepEqual(w.calls, ['retire-workers']);
});
test('a failed startup never reports readiness', async () => {
  const w = world([null]); await assert.rejects(ensure(w), /bridge_start_timeout/);
});
test('child process errors are handled and reported', async () => {
  const w = world([null]);
  w.deps.spawn = () => { const child = new EventEmitter(); child.unref = () => queueMicrotask(() => child.emit('error', Error('cannot_start'))); return child; };
  await assert.rejects(ensure(w), /cannot_start/);
});

const draining = () => { const error = Error('bridge_request_failed'); error.httpStatus = 503; throw error; };
test('a bridge that is draining is waited out and replaced, never reported as a failure', async () => {
  const sequence = [draining, draining, () => null, () => null, () => current];
  const w = world([]);
  w.deps.probe = async () => (sequence.length > 1 ? sequence.shift() : sequence[0])();
  await ensure(w);
  assert.deepEqual(w.calls[0], 'retire-workers');
  assert.deepEqual(w.calls[1].args, ['--bridge']);
});
test('a bridge that never finishes draining fails with the real reason, not a silent hang', async () => {
  const w = world([]);
  w.deps.probe = async () => draining();
  await assert.rejects(ensure(w), /bridge_request_failed/);
});
test('other bridge errors are not mistaken for draining', async () => {
  const w = world([]);
  let n = 0;
  w.deps.probe = async () => { n++; const error = Error('bridge_request_failed'); error.httpStatus = 403; throw error; };
  await assert.rejects(ensure(w), /bridge_request_failed/);
  assert.equal(n, 1);
});
test('a successful update is not failed by a bridge that cannot be replaced yet', () => {
  const main = readFileSync(new URL('../scripts/setup-tool/main.mjs', import.meta.url), 'utf8');
  const body = main.slice(main.indexOf('async function update('), main.indexOf('async function statusReport('));
  assert.match(body, /ensureSetupBridge\(\{ home: HOME, toolVersion: TOOL_VERSION \}\)\s*\.catch\(/);
});
test('a new tool waits for the old bridge to finish the run that replaced it, then takes over at once', async () => {
  const w = world([{ mode: 'cli', protocol: 1, toolVersion: '2.3.7', busy: true }, { mode: 'cli', protocol: 1, toolVersion: '2.3.7', busy: true },
    { mode: 'cli', protocol: 1, toolVersion: '2.3.7', busy: false }, null, current]);
  await ensure(w);
  assert.equal(w.calls[0], 'shutdown', 'the idle old bridge is shut down');
  assert.deepEqual(w.calls.find(c => c.args)?.args, ['--bridge'], 'and the new version starts its own');
});
test('a bridge that drops the connection while shutting down is waited out, then the new version starts its own (macOS 15)', async () => {
  const dropped = () => { const error = Error('fetch failed'); error.transient = true; throw error; };
  const sequence = [() => ({ mode: 'cli', protocol: 1, toolVersion: '2.3.7', busy: false }), dropped, dropped, () => null, () => null, () => current];
  const w = world([]);
  w.deps.probe = async () => (sequence.length > 1 ? sequence.shift() : sequence[0])();
  await ensure(w);
  assert.equal(w.calls[0], 'shutdown');
  assert.deepEqual(w.calls.find(c => c.args)?.args, ['--bridge']);
});
test('a real connection reset from the bridge is classified as transient', () => {
  const src = readFileSync(new URL('../scripts/setup-tool/setup-bridge.mjs', import.meta.url), 'utf8');
  assert.match(src, /DROPPED = new Set\(\['ECONNRESET', 'EPIPE', 'UND_ERR_SOCKET'/);
  assert.match(src, /error\?\.httpStatus !== 503 && !error\?\.transient/);
});
