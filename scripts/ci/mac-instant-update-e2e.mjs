// Real-Mac proof of the instant update (macOS 15 + 26 on the public mirror's runners). Nothing here touches production:
// the two builds carry THROWAWAY trust keys made on the runner, and a local mock control plane signs a release with them.
//
//   node scripts/ci/mac-instant-update-e2e.mjs keys <dir>
//       new ed25519 release/action key pairs; private keys stay in <dir>, public keys go to $GITHUB_ENV for build-mac.sh
//   node scripts/ci/mac-instant-update-e2e.mjs run <A.tar.gz> <B.tar.gz> <keysDir> <A version> <B version> <receiptDir>
//
// What a customer's Mac does, and what is checked:
//   1. A is installed like setup does it (core in the setup folder, .app in ~/Applications, the real LaunchAgent).
//      launchd's own run starts the loopback bridge; the bridge must still answer after that launchd job has exited,
//      and must answer the extension's CORS / private-network preflight.
//   2. The click: the server now offers B. POST /ensure-extension from the extension's origin (what the button does).
//      A downloads B, checks the signed hash, re-signs, self-tests and swaps it in, then hands off to B at once.
//      B must report its version to the control plane within seconds and replace the bridge; no FAILED line.
//   3. launchd runs B on schedule: exit code 0, a new B report, the bridge still alive afterwards.
//   4. The same self-update started by launchd itself (no click): the handed-off B must survive the end of A's job.
import http from 'node:http';
import { createHash, createPrivateKey, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { canonical } from '../../src/update-control/domain.js';
import { registerLaunchAgent, AGENT_LABEL } from '../setup-tool/launchagent.mjs';

const EXTENSION_ORIGIN = 'chrome-extension://geokjdngpomhdgjamobhgokjgphnjaed';
const [command, ...args] = process.argv.slice(2);
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const sleep = ms => new Promise(r => setTimeout(r, ms));

if (command === 'keys') {
  const dir = args[0]; fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const name of ['release', 'action']) {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    fs.writeFileSync(path.join(dir, name + '-private.pem'), privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
    const pem = publicKey.export({ type: 'spki', format: 'pem' });
    fs.appendFileSync(process.env.GITHUB_ENV, `SCB_${name.toUpperCase()}_PUBLIC_KEY<<SCB_PUBLIC_PEM\n${pem}SCB_PUBLIC_PEM\n`);
  }
  console.log('throwaway trust keys ready');
  process.exit(0);
}
if (command !== 'run') { console.error('usage: keys <dir> | run <A> <B> <keys> <vA> <vB> <out>'); process.exit(2); }

const [aPath, bPath, keysDir, vA, vB, outDir] = args;
fs.mkdirSync(outDir, { recursive: true });
const U = os.homedir(), uid = process.getuid();
const SETUP = path.join(U, 'Library', 'Application Support', 'SunoCoverBot', 'setup');
const APPS = path.join(U, 'Applications'), APP = path.join(APPS, 'SunoCoverBotSetup.app');
const EXT = path.join(U, 'Documents', 'SunoCoverBot', 'extension');
const CORE = path.join(SETUP, 'SunoCoverBotSetup-core');
const DOMAIN_LABEL = `gui/${uid}/${AGENT_LABEL}`;
const PORT = 8790, BASE = `http://127.0.0.1:${PORT}`, BRIDGE = 'http://127.0.0.1:47832';
const releaseKey = createPrivateKey(fs.readFileSync(path.join(keysDir, 'release-private.pem')));
const A = fs.readFileSync(aPath), B = fs.readFileSync(bPath);
const bUrl = `/SunoCoverBotSetup-mac-arm64-${sha(B).slice(0, 16)}.tar.gz`;
const extensionKey = JSON.parse(fs.readFileSync('extension/manifest.json', 'utf8')).key;

const receipt = { os: execFileSync('sw_vers', ['-productVersion'], { encoding: 'utf8' }).trim(), arch: process.arch, A: vA, B: vB, checks: [], timings: {} };
const fail = [];
function check(name, ok, detail = '') {
  receipt.checks.push({ name, ok: !!ok, detail: String(detail).slice(0, 400) });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  -- ' + String(detail).slice(0, 300) : ''}`);
  if (!ok) fail.push(name);
}

// ---- mock control plane -------------------------------------------------------------------------------------------
const zero = '0'.repeat(64);
function envelopeFor(version, hash, url) {
  const payload = { purpose: 'release', release_id: 'scb-' + randomUUID(), created_at: new Date().toISOString(), components: [
    { component_type: 'extension', platform: 'chrome', architecture: 'universal', version: '1.0.0', artifact_path: '/scb-extension-' + '0'.repeat(16) + '.zip',
      artifact_hash: zero, build_sha: zero, content_hash: zero, api_contract: 1, schema_min: 1, schema_max: 1 },
    { component_type: 'macos-setup', platform: 'macos', architecture: 'arm64', version, artifact_path: url, artifact_hash: hash,
      build_sha: zero, content_hash: zero, api_contract: 1, schema_min: 1, schema_max: 1 }] };
  return { payload, signature: sign(null, Buffer.from(canonical(payload)), releaseKey).toString('base64') };
}
let envelope = envelopeFor(vA, sha(A), `/SunoCoverBotSetup-mac-arm64-${sha(A).slice(0, 16)}.tar.gz`);
const reports = [], strays = [];
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, BASE);
  if (req.method === 'POST' && url.pathname === '/api/update-control/heartbeat') {
    let text = ''; for await (const chunk of req) text += chunk;
    let body = {}; try { body = JSON.parse(text); } catch { }
    reports.push({ at: Date.now(), updater_version: body.updater_version, state: body.update_state || null, error: body.last_error_code || null });
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ target: { envelope }, actions: [], next_check_ms: 300000, linked_runtime_active: false }));
  }
  if (req.method === 'GET' && url.pathname === bUrl) { res.writeHead(200, { 'content-type': 'application/gzip', 'content-length': B.length }); return res.end(B); }
  strays.push(req.method + ' ' + url.pathname); res.writeHead(404); res.end();
});
await new Promise(r => server.listen(PORT, '127.0.0.1', r));

// ---- helpers ------------------------------------------------------------------------------------------------------
const token = () => { try { return fs.readFileSync(path.join(SETUP, 'bridge-token'), 'utf8').trim(); } catch { return ''; } };
async function bridgeStatus(headers = { 'x-scb-bridge': token() }) {
  try { const r = await fetch(BRIDGE + '/status', { headers, signal: AbortSignal.timeout(3000) }); return r.ok ? await r.json() : { httpStatus: r.status }; }
  catch { return null; }
}
async function until(what, test, ms, every = 1000) {
  const end = Date.now() + ms;
  for (;;) { const value = await test(); if (value) return value; if (Date.now() > end) return null; await sleep(every); }
}
const job = () => { try { return execFileSync('/bin/launchctl', ['print', DOMAIN_LABEL], { encoding: 'utf8' }); } catch (e) { return ''; } };
const jobField = key => job().match(new RegExp(`^\\s*${key} = (.*)$`, 'm'))?.[1]?.trim() ?? null;
const jobDone = () => until('job finished', () => jobField('state') !== 'running', 180000, 1000);
const log = () => { try { return fs.readFileSync(path.join(SETUP, 'update.log'), 'utf8'); } catch { return ''; } };
const logSince = mark => log().slice(mark);
const selftest = file => { const out = path.join(os.tmpdir(), 'st-' + randomUUID() + '.json'); try { execFileSync(file, ['--selftest-file', out], { timeout: 30000 }); return JSON.parse(fs.readFileSync(out, 'utf8')).tool; } catch (e) { return 'error: ' + e.message; } };
const reportOf = (version, after) => until('report ' + version, () => reports.find(r => r.updater_version === version && r.at >= after), 120000, 500);
function installA() {
  fs.rmSync(APP, { recursive: true, force: true }); fs.mkdirSync(APPS, { recursive: true });
  execFileSync('tar', ['-xzf', aPath, '-C', APPS]);
  fs.mkdirSync(SETUP, { recursive: true });
  // Replace by rename, as managed-update.mjs does: overwriting a signed Mach-O in place (same inode) can make the
  // kernel kill its next launch with no output at all - a harness artefact, not product behaviour.
  const staged = CORE + '.e2e-' + randomUUID();
  fs.copyFileSync(path.join(APP, 'Contents', 'Resources', 'SunoCoverBotSetup-core'), staged); fs.chmodSync(staged, 0o755); fs.renameSync(staged, CORE);
  fs.writeFileSync(path.join(SETUP, 'setup-version.json'), JSON.stringify({ version: vA, sha256: sha(A) }));
}

try {
  // ---- 1. install A the way setup leaves a Mac, then let launchd run it ------------------------------------------
  fs.rmSync(SETUP, { recursive: true, force: true });
  fs.mkdirSync(EXT, { recursive: true });
  fs.writeFileSync(path.join(EXT, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'Suno CoverBot', version: '1.0.0', key: extensionKey }));
  installA();
  fs.writeFileSync(path.join(SETUP, 'updater.json'), JSON.stringify({ base: BASE, directory: EXT, key: extensionKey }, null, 2));
  check('A self-test reports the version under test', selftest(CORE) === vA, selftest(CORE));
  // The only test-only switch: the tool accepts a plain-http control plane on 127.0.0.1 when SCB_UPDATER_TEST=1.
  execFileSync('/bin/launchctl', ['setenv', 'SCB_UPDATER_TEST', '1']);
  const t1 = Date.now();
  const agent = registerLaunchAgent({ corePath: CORE, home: SETUP });
  check('the real LaunchAgent is registered (core --update every 900 s)', agent.loaded && agent.runsUpdate && agent.interval, JSON.stringify(agent));
  check('launchd\'s run of A reports to the control plane', await reportOf(vA, t1), JSON.stringify(reports.slice(-3)));
  await jobDone();
  check('launchd\'s run of A exits 0', jobField('last exit code') === '0', jobField('last exit code'));
  const bridgeA = await until('bridge', async () => { const s = await bridgeStatus(); return s?.ok && s; }, 30000);
  check('the loopback bridge is up', bridgeA?.toolVersion === vA, JSON.stringify(bridgeA));
  await sleep(20000);
  const survived = await bridgeStatus();
  check('the bridge survives the end of the launchd job (20 s later)', survived?.ok && survived.toolVersion === vA, JSON.stringify(survived) + ' job state=' + jobField('state'));
  try {
    const pre = await fetch(BRIDGE + '/status', { method: 'OPTIONS', headers: { Origin: EXTENSION_ORIGIN, 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Private-Network': 'true' } });
    check('the extension\'s preflight is allowed (CORS + private network)', pre.status === 204 && pre.headers.get('access-control-allow-origin') === EXTENSION_ORIGIN && pre.headers.get('access-control-allow-private-network') === 'true', pre.status + ' ' + [...pre.headers].join(';'));
    const viaExtension = await bridgeStatus({ Origin: EXTENSION_ORIGIN });
    check('the extension\'s own status call is answered', viaExtension?.ok === true && viaExtension.installed === true, JSON.stringify(viaExtension));
  } catch (error) { check('the extension\'s preflight is allowed (CORS + private network)', false, error.message); }

  // ---- 2. the click ---------------------------------------------------------------------------------------------
  envelope = envelopeFor(vB, sha(B), bUrl);
  const mark2 = log().length, t2 = Date.now();
  let clickResult;
  try {
    const r = await fetch(BRIDGE + '/ensure-extension', { method: 'POST', headers: { Origin: EXTENSION_ORIGIN }, signal: AbortSignal.timeout(280000) });
    clickResult = { status: r.status, body: await r.json().catch(() => null) };
  } catch (error) { clickResult = { error: error.message }; }
  receipt.timings.click_run_ms = Date.now() - t2;
  check('the click is accepted and A\'s run finishes', clickResult.status === 200 && clickResult.body?.ok === true, JSON.stringify(clickResult));
  const reportB = await reportOf(vB, t2);
  receipt.timings.click_to_new_version_report_ms = reportB ? reportB.at - t2 : null;
  check(`B reports ${vB} right after the click (no scheduled run needed)`, reportB && reportB.at - t2 < 120000, receipt.timings.click_to_new_version_report_ms + ' ms');
  const bridgeB = await until('bridge B', async () => { const s = await bridgeStatus(); return s?.toolVersion === vB && s; }, 60000);
  receipt.timings.click_to_new_bridge_ms = bridgeB ? Date.now() - t2 : null;
  check('the bridge is now B', !!bridgeB, JSON.stringify(await bridgeStatus()));
  await sleep(3000);
  const text2 = logSince(mark2);
  check('update.log: A swapped in B', text2.includes(`setup tool ${vA} -> ${vB} installed`), text2);
  check('update.log: A handed off to B at once', text2.includes(`handed off immediately to setup tool ${vB}`), text2);
  check('update.log: no FAILED line', !/FAILED/.test(text2), text2);
  check('the installed core is B', selftest(CORE) === vB, selftest(CORE));
  check('the installed .app is B', selftest(path.join(APP, 'Contents', 'Resources', 'SunoCoverBotSetup-core')) === vB);
  let signed = true; try { execFileSync('/usr/bin/codesign', ['--verify', '--strict', CORE]); } catch (e) { signed = String(e.stderr || e.message); }
  check('the new core passes codesign --verify --strict', signed === true, signed);
  check('the LaunchAgent still runs the same core path', job().includes(CORE) && /--update/.test(job()));

  // ---- 3. launchd runs B on schedule --------------------------------------------------------------------------------
  const mark3 = log().length, t3 = Date.now();
  execFileSync('/bin/launchctl', ['kickstart', '-k', DOMAIN_LABEL]);
  check('launchd\'s run of B reports', await reportOf(vB, t3));
  await jobDone();
  check('launchd\'s run of B exits 0', jobField('last exit code') === '0', jobField('last exit code'));
  await sleep(15000);
  const after3 = await bridgeStatus();
  check('the bridge is alive after B\'s launchd job ended', after3?.ok && after3.toolVersion === vB, JSON.stringify(after3));
  check('update.log: no FAILED line in the scheduled run', !/FAILED/.test(logSince(mark3)), logSince(mark3));

  // ---- 4. the same self-update started by launchd (customers who never click) -----------------------------------------
  await fetch(BRIDGE + '/shutdown', { method: 'POST', headers: { 'x-scb-bridge': token() } }).catch(() => {});
  await until('bridge down', async () => !(await bridgeStatus()), 20000, 500);
  installA();
  const mark4 = log().length, t4 = Date.now();
  execFileSync('/bin/launchctl', ['kickstart', '-k', DOMAIN_LABEL]);
  const reportB4 = await reportOf(vB, t4);
  receipt.timings.scheduled_to_new_version_report_ms = reportB4 ? reportB4.at - t4 : null;
  check('launchd-started self-update: B reports within the same run (handoff survives the job)', !!reportB4, receipt.timings.scheduled_to_new_version_report_ms + ' ms');
  await jobDone();
  receipt.phase4_last_exit = jobField('last exit code');
  const bridge4 = await until('bridge B (4)', async () => { const s = await bridgeStatus(); return s?.toolVersion === vB && s; }, 60000);
  check('launchd-started self-update: the bridge is B and stays up', !!bridge4, JSON.stringify(await bridgeStatus()));
  const text4 = logSince(mark4);
  check('launchd-started self-update: handed off, no FAILED line', text4.includes(`handed off immediately to setup tool ${vB}`) && !/FAILED/.test(text4), text4);
} catch (error) {
  check('journey ran to the end', false, error.stack || error.message);
} finally {
  receipt.reports = reports.map(r => ({ ...r, at: new Date(r.at).toISOString() }));
  receipt.strays = strays;
  receipt.update_log = log().split('\n').slice(-60);
  try { receipt.launchd_log = fs.readFileSync(path.join(SETUP, 'launchd.log'), 'utf8').split('\n').slice(-40); } catch { }
  receipt.passed = fail.length === 0; receipt.failed = fail;
  fs.writeFileSync(path.join(outDir, 'receipt.json'), JSON.stringify(receipt, null, 2));
  console.log('\n' + JSON.stringify({ os: receipt.os, passed: receipt.passed, failed: fail, timings: receipt.timings }, null, 2));
  console.log('--- update.log\n' + receipt.update_log.join('\n'));
  try { await fetch(BRIDGE + '/shutdown', { method: 'POST', headers: { 'x-scb-bridge': token() } }); } catch { }
  try { execFileSync('/bin/launchctl', ['bootout', DOMAIN_LABEL]); } catch { }
  server.close();
  process.exit(fail.length ? 1 : 0);
}
