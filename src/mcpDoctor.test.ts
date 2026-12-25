// The extension's MCP setup check. It runs the CLI's `mcp doctor --json` in a
// child (mocked here), falls back to the bundled library when that CLI has no
// doctor, owns the timeout, and reuses an answer until the folder's MCP files
// change or the user asks again. The panel offers Repair only for a repairable
// finding and never turns a shell string from the report into a button.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import {
  CLI_VERSION_PROBE_MS,
  DOCTOR_TTL_MS,
  MCP_BACKOFF_BASE_MS,
  MCP_BACKOFF_MAX_MS,
  MCP_DOCTOR_MIN_VERSION,
  acceptPanelCommand,
  bundledDoctorWorker,
  codeSpans,
  doctorView,
  forgetMcpDoctor,
  formatDoctorText,
  mcpCardFlags,
  mcpDoctorPanelHtml,
  offerRepair,
  onMcpDoctorResult,
  reapMcpDoctors,
  repairPromptDecision,
  repairPromptKey,
  repairedNote,
  renderMcpDoctorBody,
  resetMcpDoctorForTests,
  requireEsmLaunchOptions,
  resolveAutodevCli,
  runMcpDoctor,
  scrubDoctorText,
  summarizeDoctorReport,
} from './mcpDoctor.ts';

const dir = mkdtempSync(join(tmpdir(), 'autodev-mcp-doctor-'));
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));

const TOKEN = 'agt_' + 'abcdefghijklmnop';

const REPORT = {
  api: 1,
  status: 'error',
  entries: [
    {
      name: 'pixel-office-alice',
      status: 'error',
      findings: [
        {
          status: 'error',
          reason: 'npx’s copy of autodev-cli is incomplete',
          fix: 'Run the repair',
          command: 'autodev mcp doctor --repair "/x"',
          repairable: true,
        },
        { status: 'error', reason: 'It runs autodev-cli 1.6.0, but its arguments need 1.9.2 or newer (--no-worker)' },
      ],
    },
    { name: 'memory', status: 'ok', findings: [] },
  ],
  findings: [{ status: 'warn', reason: 'An older autodev-cli 1.6.0 is on PATH', command: 'npm install -g autodev-cli@latest' }],
};

const OK_REPORT = { status: 'ok', entries: [], findings: [] };

interface Call { cmd: string; args: string[]; opts: Record<string, unknown> }
interface Answer { stdout?: string; stderr?: string; err?: unknown; hang?: boolean; delay?: number }

let nextPid = 4000;
function fakeExec(answers: Answer[], calls: Call[]) {
  return ((cmd: string, args: string[], opts: Record<string, unknown>, cb: (e: unknown, out: string, err: string) => void) => {
    calls.push({ cmd, args, opts });
    const answer = answers.shift() ?? { stdout: JSON.stringify(OK_REPORT) };
    const child = { pid: nextPid++, kill() { /* mocked */ } };
    if (!answer.hang) {
      setTimeout(() => cb(answer.err ?? null, answer.stdout ?? '', answer.stderr ?? ''), answer.delay ?? 0);
    }
    return child;
  }) as unknown as typeof execFile;
}

const killed: Array<number | undefined> = [];
function deps(exec: ReturnType<typeof fakeExec>, extra: Record<string, unknown> = {}) {
  return {
    execFile: exec,
    resolve: () => ({ cmd: '/usr/bin/node', prefix: ['/b/autodev.js'], via: 'bundled' as const }),
    inProcessFallback: false,
    now: () => 1000,
    killTree: (pid: number | undefined) => { killed.push(pid); },
    env: { PATH: '/usr/bin', AUTODEV_ATTACHED: '1', HOME: '/h' },
    ...extra,
  };
}

test.beforeEach(() => {
  resetMcpDoctorForTests();
  killed.length = 0;
});

test('summarize: problems from entries and the machine, errors first, repairable flagged, secrets scrubbed', () => {
  const summary = summarizeDoctorReport(REPORT, 5);
  assert.equal(summary.ok, true);
  if (!summary.ok) { return; }
  assert.equal(summary.status, 'error');
  assert.equal(summary.checked, 2);
  assert.equal(summary.repairable, true);
  assert.deepEqual(summary.problems.map((p) => [p.status, p.server ?? '']), [
    ['error', 'pixel-office-alice'],
    ['error', 'pixel-office-alice'],
    ['warn', ''],
  ]);
  assert.equal(summary.problems[0].command, 'autodev mcp doctor --repair "/x"');
  const leaked = summarizeDoctorReport({ error: `not a folder, key ${TOKEN}` });
  assert.equal(leaked.ok, false);
  if (!leaked.ok) { assert.equal(leaked.error.includes(TOKEN), false); }
  assert.equal(summarizeDoctorReport({ status: 'weird' }).ok, false);
  assert.equal(summarizeDoctorReport(null).ok, false);
  const dirty = summarizeDoctorReport({
    status: 'error',
    entries: [{ name: 'pixel-office', findings: [{ status: 'error', reason: `bearer ${TOKEN} rejected` }] }],
  });
  assert.equal(dirty.ok, true);
  if (dirty.ok) { assert.equal(dirty.problems[0].reason.includes(TOKEN), false); }
  assert.equal(scrubDoctorText(`Bearer ${TOKEN}`).includes(TOKEN), false);
});

test('card flags: pixel-office, SyntheticMem, a machine-level error, and anything else', () => {
  const office = summarizeDoctorReport(REPORT, 1);
  assert.deepEqual(mcpCardFlags(office), { office: true, memory: false });
  const memory = summarizeDoctorReport({
    status: 'error',
    entries: [{ name: 'syntheticmem', findings: [{ status: 'error', reason: 'will not start' }] }],
  });
  assert.deepEqual(mcpCardFlags(memory), { office: false, memory: true });
  const machine = summarizeDoctorReport({
    status: 'error',
    entries: [],
    findings: [{ status: 'error', reason: 'node was not found' }],
  });
  assert.deepEqual(mcpCardFlags(machine), { office: true, memory: true });
  const other = summarizeDoctorReport({
    status: 'error',
    entries: [{ name: 'playwright', findings: [{ status: 'error', reason: 'npx missing' }] }],
  });
  assert.deepEqual(mcpCardFlags(other), { office: true, memory: false });
  assert.deepEqual(mcpCardFlags(summarizeDoctorReport(OK_REPORT)), { office: false, memory: false });
  assert.deepEqual(mcpCardFlags({ ok: false, unavailable: true, error: 'x' }), { office: false, memory: false });
});

test('passive check: bundled CLI in a child, files only, AUTODEV_* dropped, no execFile timeout', async () => {
  const calls: Call[] = [];
  const summary = await runMcpDoctor(dir, { force: true }, deps(fakeExec([
    { stdout: JSON.stringify(REPORT), err: Object.assign(new Error('exit 1'), { code: 1 }) },
  ], calls)));
  assert.equal(summary.ok && summary.status, 'error');
  assert.equal(calls.length, 1);
  const call = calls[0];
  assert.equal(call.cmd, '/usr/bin/node');
  assert.deepEqual(call.args, ['/b/autodev.js', 'mcp', 'doctor', '--json', '--no-version-probe', '--deadline', '60', dir]);
  assert.equal((call.opts.env as Record<string, string>).AUTODEV_ATTACHED, undefined);
  assert.equal((call.opts.env as Record<string, string>).HOME, '/h');
  assert.equal(call.opts.timeout, undefined);
  assert.equal(call.opts.windowsHide, true);
  assert.equal(call.opts.cwd, dir);
  const full = await runMcpDoctor(dir, { full: true, force: true }, deps(fakeExec([], calls)));
  assert.equal(full.ok, true);
  assert.deepEqual(calls[1].args, ['/b/autodev.js', 'mcp', 'doctor', '--json', '--timeout', '30', '--deadline', '120', dir]);
  assert.equal(calls[1].args.includes('--probe-third-party'), false);
  const repair = await runMcpDoctor(dir, { repair: true, force: true }, deps(fakeExec([
    { stdout: JSON.stringify({ ...OK_REPORT, repaired: ['/cache/one'] }) },
  ], calls)));
  assert.ok(repair.ok && repair.repaired === 1);
  assert.ok(calls[2].args.includes('--repair'));
  assert.ok(calls[2].args.includes('--timeout'), 'repair re-checks with the full limits');
  assert.equal(calls[2].args.includes('--no-version-probe'), false);
});

test('timeout and deactivate kill the CLI', async () => {
  const calls: Call[] = [];
  const summary = await runMcpDoctor(dir, { force: true }, deps(fakeExec([{ hang: true }], calls), { timeoutMs: 30 }));
  assert.equal(summary.ok, false);
  if (!summary.ok) {
    assert.equal(summary.error, 'The MCP check took too long and was stopped.');
    assert.equal(summary.checkedAt, 1000);
  }
  assert.equal(killed.length, 1);
  assert.equal(typeof killed[0], 'number');
  const pending = runMcpDoctor(dir, { force: true, full: true }, deps(fakeExec([{ hang: true }], calls), { timeoutMs: 60_000 }));
  await new Promise((resolve) => setTimeout(resolve, 20));
  reapMcpDoctors();
  const stopped = await pending;
  assert.equal(stopped.ok, false);
  if (!stopped.ok) { assert.equal(stopped.error, 'The MCP check was stopped.'); }
});

test('an answer is kept until forgotten, forced, repaired or 30 minutes old; one folder never overlaps', async () => {
  const calls: Call[] = [];
  const d = deps(fakeExec([], calls));
  await runMcpDoctor(dir, { force: true }, d);
  await runMcpDoctor(dir, {}, d);
  await runMcpDoctor(dir, {}, d);
  assert.equal(calls.length, 1);
  await runMcpDoctor(dir, { full: true }, d);
  assert.equal(calls.length, 2, 'the explicit check is cached on its own');
  let clock = 1000;
  const timed = deps(fakeExec([], calls), { now: () => clock });
  await runMcpDoctor(dir, { force: true }, timed);
  clock += DOCTOR_TTL_MS - 1;
  await runMcpDoctor(dir, {}, timed);
  assert.equal(calls.length, 3);
  clock += 2;
  await runMcpDoctor(dir, {}, timed);
  assert.equal(calls.length, 4, 'past the TTL it asks again');
  forgetMcpDoctor(dir);
  await runMcpDoctor(dir, {}, d);
  assert.equal(calls.length, 5);

  const slowCalls: Call[] = [];
  const order: string[] = [];
  const slow = deps(fakeExec([
    { delay: 40, stdout: JSON.stringify(REPORT) },
    { stdout: JSON.stringify({ ...OK_REPORT, repaired: [] }) },
  ], slowCalls));
  const first = runMcpDoctor(dir, { force: true }, slow).then(() => order.push('check'));
  const second = runMcpDoctor(dir, { repair: true }, slow).then(() => order.push('repair'));
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(slowCalls.length, 1, 'repair waits for the check already running');
  await Promise.all([first, second]);
  assert.deepEqual(order, ['check', 'repair']);
  assert.equal(slowCalls.length, 2);
});

test('a CLI without the doctor falls back to the bundled library; failures are scrubbed and not cached', async () => {
  const calls: Call[] = [];
  let inProcessRuns = 0;
  const old = await runMcpDoctor(dir, { force: true }, deps(fakeExec([
    { stderr: "error: unknown command 'doctor'\n", err: Object.assign(new Error('x'), { code: 1 }) },
  ], calls), {
    inProcessFallback: true,
    inProcess: async () => { inProcessRuns += 1; return OK_REPORT; },
  }));
  assert.equal(old.ok, true);
  assert.equal(inProcessRuns, 1);
  assert.equal(calls.length, 1, 'the old CLI was tried first');

  const bad = await runMcpDoctor(dir, { force: true }, deps(fakeExec([
    { stderr: `boom with ${TOKEN} key\n`, err: Object.assign(new Error('x'), { code: 1 }) },
  ], calls)));
  assert.equal(bad.ok, false);
  if (!bad.ok) { assert.equal(bad.error.includes(TOKEN), false); }
  await runMcpDoctor(dir, {}, deps(fakeExec([], calls)));
  assert.equal(calls.length, 3, 'the failure was not cached');

  const none = await runMcpDoctor(dir, { force: true }, deps(fakeExec([], calls), {
    resolve: () => null,
    inProcessFallback: false,
  }));
  assert.equal(none.ok, false);
  if (!none.ok) { assert.equal(none.unavailable, true); }
  assert.deepEqual(await runMcpDoctor('relative/dir', {}, deps(fakeExec([], calls))), { ok: false, error: 'No folder to check.' });
  assert.deepEqual(await runMcpDoctor(join(dir, 'missing'), {}, deps(fakeExec([], calls))), { ok: false, error: 'That folder does not exist.' });
});

test('resolveAutodevCli: override, then the bundled package, then detectBinPath', () => {
  const files = new Set<string>();
  const base = {
    platform: 'linux' as const,
    homedir: '/home/dev',
    execPath: '/usr/bin/node',
    fileExists: (p: string) => files.has(p),
    extensionPath: '/ext',
  };
  files.add('/opt/autodev.js');
  assert.deepEqual(resolveAutodevCli({ ...base, env: { AUTODEV_CLI_JS: '/opt/autodev.js', PATH: '' } }), {
    cmd: '/usr/bin/node', prefix: ['/opt/autodev.js'], via: 'env',
  });
  files.add('/ext/node_modules/autodev-cli/bin/autodev.js');
  files.add('/home/dev/.local/bin/autodev');
  assert.equal(resolveAutodevCli({
    ...base,
    env: { PATH: '/home/dev/.local/bin', HOME: '/home/dev' },
  })?.via, 'bundled');
  files.delete('/ext/node_modules/autodev-cli/bin/autodev.js');
  files.add('/autodev-cli/bin/autodev.js'); // a sibling checkout is not used
  assert.notEqual(resolveAutodevCli({ ...base, env: { PATH: '' } })?.via, 'bundled');
  files.delete('/autodev-cli/bin/autodev.js');
  const onPath = resolveAutodevCli({
    ...base,
    env: { PATH: '/home/dev/.local/bin' },
  });
  assert.equal(onPath?.via, 'path');
  assert.equal(onPath?.cmd, '/home/dev/.local/bin/autodev');
  assert.deepEqual(onPath?.prefix, []);
  // detectBinPath still searches ~/.local/bin when PATH is empty, so the known
  // binary has to be gone before "nothing installed" is null.
  files.delete('/home/dev/.local/bin/autodev');
  assert.equal(resolveAutodevCli({ ...base, extensionPath: undefined, env: { PATH: '' } }), null);
});

test('a Windows .cmd shim is not spawned, and EINVAL falls through to the bundled doctor', async () => {
  const calls: Call[] = [];
  let runs = 0;
  const shim = await runMcpDoctor(dir, { force: true }, deps(fakeExec([], calls), {
    resolve: () => ({ cmd: 'C:\\Users\\dev\\AppData\\npm\\autodev.cmd', prefix: [], via: 'path' as const }),
    inProcessFallback: true,
    inProcess: async () => { runs += 1; return OK_REPORT; },
  }));
  assert.equal(calls.length, 0, 'execFile cannot launch a .cmd');
  assert.equal(runs, 1);
  assert.equal(shim.ok, true);

  const calls2: Call[] = [];
  let runs2 = 0;
  const fell = await runMcpDoctor(dir, { force: true }, deps(fakeExec([
    { err: Object.assign(new Error('spawn EINVAL'), { code: 'EINVAL' }), stderr: 'not a script' },
  ], calls2), {
    inProcessFallback: true,
    inProcess: async () => { runs2 += 1; return OK_REPORT; },
  }));
  assert.equal(calls2.length, 1);
  assert.equal(runs2, 1);
  assert.equal(fell.ok, true);
});

test('a full check drops the passive answer, and a timed-out in-process repair blocks the next one', async () => {
  const calls: Call[] = [];
  const d = deps(fakeExec([
    { stdout: JSON.stringify(REPORT) },
    { stdout: JSON.stringify(OK_REPORT) },
    { stdout: JSON.stringify(OK_REPORT) },
  ], calls));
  const passive = await runMcpDoctor(dir, { force: true }, d);
  assert.equal(passive.ok && passive.status, 'error');
  const full = await runMcpDoctor(dir, { full: true, force: true }, d);
  assert.equal(full.ok && full.status, 'ok');
  const again = await runMcpDoctor(dir, {}, d);
  assert.equal(again.ok && again.status, 'ok');
  assert.equal(calls.length, 3, 'the passive error was not reused after the full check');

  let release: (report: unknown) => void = () => {};
  const hung = new Promise<unknown>((resolve) => { release = resolve; });
  let runs = 0;
  const slowCalls: Call[] = [];
  const slow = deps(fakeExec([
    { stderr: "error: unknown command 'doctor'\n" },
  ], slowCalls), {
    inProcessFallback: true,
    timeoutMs: 30,
    inProcess: () => { runs += 1; return hung; },
  });
  const first = runMcpDoctor(dir, { repair: true, force: true }, slow);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(runs, 1);
  let secondStarted = false;
  const second = runMcpDoctor(dir, { repair: true, force: true }, deps(fakeExec([
    { stderr: "error: unknown command 'doctor'\n" },
  ], slowCalls), {
    inProcessFallback: true,
    inProcess: async () => { secondStarted = true; runs += 1; return OK_REPORT; },
  }));
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(secondStarted, false, 'the next repair waits for the in-process call that the UI gave up on');
  release(OK_REPORT);
  const gaveUp = await first;
  assert.equal(gaveUp.ok, false);
  await second;
  assert.equal(secondStarted, true);
  assert.equal(runs, 2);
});

test('view and panel: Repair is one button, shell commands stay text, secrets and markup do not get through', () => {
  const summary = summarizeDoctorReport(REPORT, 1);
  const view = doctorView(summary, { quiet: false });
  assert.ok(view);
  assert.equal(view.tone, 'error');
  assert.equal(view.canRepair, true);
  assert.match(view.headline, /pixel-office-alice/);
  assert.match(view.headline, /Repair fixes it/);
  assert.equal(doctorView(summarizeDoctorReport(OK_REPORT), { quiet: true }), null);
  assert.equal(doctorView({ ok: false, unavailable: true, error: 'x' }, { quiet: true }), null);
  assert.match(doctorView({ ok: false, unavailable: true, error: 'x' }, { quiet: false })!.headline, /cannot check/);
  assert.match(repairedNote({ ok: true, status: 'ok', problems: [], repairable: false, checked: 1, checkedAt: 1, repaired: 1 }), /Deleted 1 broken copy/);
  assert.deepEqual(codeSpans('run `npm install -g autodev-cli` now'), ['run ', 'npm install -g autodev-cli', ' now']);
  assert.deepEqual(codeSpans('odd ` tick'), ['odd ` tick']);

  const html = mcpDoctorPanelHtml({
    workspace: '/work/project',
    phase: 'ready',
    summary,
    extensionVersion: '1.0.397',
    note: repairedNote({ ok: true, status: 'warn', problems: [], repairable: false, checked: 1, checkedAt: 1, repaired: 2 }),
  }, 'abc+/=');
  assert.match(html, /data-action="repair"/);
  assert.match(html, /AutoDev extension 1\.0\.397/);
  assert.equal(html.includes('data-action="autodev mcp doctor --repair'), false);
  assert.match(html, /<code class="cmd">npm install -g autodev-cli@latest<\/code>/);
  assert.match(html, /default-src 'none'/);
  assert.equal(/\sstyle=/.test(renderMcpDoctorBody({ workspace: '/work', phase: 'ready', summary })), false);

  const hostile = renderMcpDoctorBody({
    workspace: '/work/<script>',
    phase: 'ready',
    summary: {
      ok: true,
      status: 'error',
      repairable: false,
      checked: 1,
      checkedAt: 1,
      problems: [{ status: 'error', server: '<img src=x>', reason: `see ${TOKEN}`, command: 'rm -rf /' }],
    },
  });
  assert.equal(hostile.includes('<img'), false);
  assert.equal(hostile.includes('<script>'), false);
  assert.equal(hostile.includes(TOKEN), false);
  assert.equal(hostile.includes('data-action="repair"'), false);
  assert.match(hostile, /rm -rf \//);
  assert.match(formatDoctorText(summary, '/work'), /Repair deletes only idle/);

  const checking = renderMcpDoctorBody({ workspace: '/work', phase: 'checking', summary: null });
  assert.match(checking, /Checking whether the MCP servers/);
  assert.equal(checking.includes('data-action'), false);
});

const KEY_BODY = '0123456789abcdef';
/** Long enough for the CLI's 20- and 25-character prefix minimums. Built from fragments. */
const LONG_BODY = KEY_BODY + KEY_BODY + 'wxyz1234';
/** Fake keys, built from fragments so the source never holds a whole credential. */
const SECRET_SHAPES = [
  'agt_' + KEY_BODY,
  'pat_' + KEY_BODY,
  'msk_' + KEY_BODY + KEY_BODY,
  'msk_' + 'ab.cd-' + KEY_BODY,
  'sk-ant-' + LONG_BODY,
  'sk-' + LONG_BODY,
  'ghp_' + LONG_BODY,
  'gho_' + LONG_BODY,
  'ghs_' + LONG_BODY,
  'ghu_' + LONG_BODY,
  'ghr_' + LONG_BODY,
  'github_pat_' + LONG_BODY,
  'AIza' + LONG_BODY,
  'xoxb-' + '1-' + LONG_BODY,
  'AKIA' + 'ABCDEFGHIJKLMNOP',
  'sk_live_' + LONG_BODY,
  'pk_test_' + LONG_BODY,
];

test('one redactor covers every secret shape on the panel, the channel, and the headline', () => {
  const token = 'tok' + KEY_BODY;
  const query = `wss://mem.example/socket?token=${token}&endpoint=bob`;
  const amp = `hook&token=${token}`;
  const blob = [...SECRET_SHAPES, query, amp].join(' ');
  for (const shape of SECRET_SHAPES) {
    assert.equal(scrubDoctorText(shape).includes(shape), false, shape);
    assert.equal(scrubDoctorText(`see ${shape} now`).includes(KEY_BODY), false, shape);
  }
  assert.equal(scrubDoctorText(query).includes(token), false, 'token query');
  assert.equal(scrubDoctorText(amp).includes(token), false, '&token=');
  assert.equal(scrubDoctorText('package sk-learn stays'), 'package sk-learn stays');
  assert.equal(scrubDoctorText('package sk-learn.'), 'package sk-learn.');
  assert.equal(scrubDoctorText('see sk-learn, please'), 'see sk-learn, please');
  assert.equal(scrubDoctorText('sk-learn_ and sk-learn-'), 'sk-learn_ and sk-learn-');
  assert.equal(scrubDoctorText('sk-abcdef.'), 'sk-abcdef.');
  for (const name of ['task-master-ai', 'desk-booking', 'disk-cleanup', 'risk-manager', 'desk-REDACTED']) {
    assert.equal(scrubDoctorText(`npx's copy of ${name} is missing node_modules/${name}/package.json`), `npx's copy of ${name} is missing node_modules/${name}/package.json`, name);
  }
  assert.equal(scrubDoctorText('exit code: 1'), 'exit code: 1');
  assert.equal(scrubDoctorText('{"code": 1}'), '{"code": 1}');

  const leaked = summarizeDoctorReport({ error: blob });
  assert.equal(leaked.ok, false);
  if (!leaked.ok) {
    for (const shape of SECRET_SHAPES) { assert.equal(leaked.error.includes(shape), false, shape); }
    assert.equal(leaked.error.includes(token), false);
  }
  const dirty = summarizeDoctorReport({
    status: 'error',
    entries: [{
      name: 'pixel-office-' + SECRET_SHAPES[2],
      findings: [{ status: 'error', reason: blob, command: `curl '${query}'`, repairable: true }],
    }],
  }, 5);
  assert.equal(dirty.ok, true);
  if (!dirty.ok) { return; }
  const view = doctorView(dirty, { quiet: false });
  const panel = renderMcpDoctorBody({ workspace: `/work/${SECRET_SHAPES[2]}`, phase: 'ready', summary: dirty });
  const channel = formatDoctorText(dirty, `/work/${SECRET_SHAPES[2]}`);
  const shown = `${view?.headline ?? ''}\n${panel}\n${channel}`;
  for (const shape of SECRET_SHAPES) { assert.equal(shown.includes(shape), false, shape); }
  assert.equal(shown.includes(token), false, 'token reached a doctor surface');
  assert.equal(shown.includes(KEY_BODY), false, 'a key fragment reached a doctor surface');
});

test('card flags: connection timeouts and Claude per-server records, not every warning', () => {
  const now = Date.parse('2026-12-22T12:00:00Z');
  const recent = new Date(now - 60_000).toISOString();
  const stale = new Date(now - 4 * 24 * 60 * 60 * 1000).toISOString();
  const timeout = summarizeDoctorReport({
    status: 'warn',
    entries: [{
      name: 'pixel-office-alice',
      findings: [{ status: 'warn', reason: 'Claude Code gave it 10s (CONNECT_TIMEOUT, 4 of the last 5 starts).' }],
    }],
  }, now);
  assert.deepEqual(mcpCardFlags(timeout), { office: true, memory: false });
  const memory = summarizeDoctorReport({
    status: 'warn',
    entries: [{
      name: 'syntheticmem',
      findings: [{ status: 'warn', reason: 'connection failed: ECONNREFUSED' }],
    }],
  }, now);
  assert.deepEqual(mcpCardFlags(memory), { office: false, memory: true });
  const oldCli = summarizeDoctorReport({
    status: 'warn',
    findings: [{ status: 'warn', reason: 'An older autodev-cli 1.6.0 is on PATH' }],
  }, now);
  assert.deepEqual(mcpCardFlags(oldCli), { office: false, memory: false });

  const fromClaude = summarizeDoctorReport({
    status: 'warn',
    entries: [{
      name: 'pixel-office-bob',
      findings: [{ status: 'warn', reason: 'An older autodev-cli 1.6.0 is on PATH' }],
      claude: { last: 'timeout', timeouts: 3, attempts: 4, lastTimeoutAt: recent },
    }],
  }, now);
  assert.equal(fromClaude.ok && fromClaude.connections?.[0].last, 'timeout');
  assert.deepEqual(mcpCardFlags(fromClaude), { office: true, memory: false });
  const failed = summarizeDoctorReport({
    status: 'warn',
    entries: [{
      name: 'syntheticmem',
      findings: [],
      claude: { last: 'failed', timeouts: 0, lastError: 'connect failed', lastAt: recent },
    }],
  }, now);
  assert.deepEqual(mcpCardFlags(failed), { office: false, memory: true });
  const recovered = summarizeDoctorReport({
    status: 'warn',
    entries: [{
      name: 'pixel-office-alice',
      findings: [],
      claude: { last: 'connected', timeouts: 4, lastTimeoutAt: recent },
    }],
  }, now);
  assert.deepEqual(mcpCardFlags(recovered), { office: false, memory: false });
  // The bundled doctor still emits this warn after a later successful start.
  const recoveredWarn = summarizeDoctorReport({
    status: 'warn',
    entries: [{
      name: 'pixel-office-alice',
      findings: [{
        status: 'warn',
        reason: 'Claude Code gave “pixel-office-alice” 10s to start and it didn\'t answer in time (CONNECT_TIMEOUT, 2026-12-22 11:00 UTC; 2 of the last 4 starts). The machine was busy or npx was slow. Its latest start connected (in 2s).',
      }],
      claude: { last: 'connected', timeouts: 2, lastTimeoutAt: recent },
    }],
  }, now);
  assert.deepEqual(mcpCardFlags(recoveredWarn), { office: false, memory: false });
  const setting = summarizeDoctorReport({
    status: 'warn',
    findings: [{
      status: 'warn',
      reason: '.claude/settings.json sets MCP_TIMEOUT, but Claude Code ignores it there (it reads it only from ~/.claude/settings.json or the environment), so the timeout is 30s.',
    }],
  }, now);
  assert.deepEqual(mcpCardFlags(setting), { office: false, memory: false });
  // A top-level warn has no server field. A connected record keeps the link off,
  // and a sentence that names Pixel Office does not light the memory card.
  const topLevelRecovered = summarizeDoctorReport({
    status: 'warn',
    entries: [{
      name: 'pixel-office-alice',
      findings: [],
      claude: { last: 'connected', timeouts: 2, lastTimeoutAt: recent },
    }],
    findings: [{ status: 'warn', reason: 'CONNECT_TIMEOUT on the latest start' }],
  }, now);
  assert.deepEqual(mcpCardFlags(topLevelRecovered), { office: false, memory: false });
  const namedTopLevel = summarizeDoctorReport({
    status: 'warn',
    findings: [{
      status: 'warn',
      reason: 'Claude Code gave “pixel-office-bob” 10s to start and it didn\'t answer in time (CONNECT_TIMEOUT, 2026-12-22 11:00 UTC; 2 of the last 4 starts).',
    }],
  }, now);
  assert.deepEqual(mcpCardFlags(namedTopLevel), { office: true, memory: false });
  const old = summarizeDoctorReport({
    status: 'warn',
    entries: [{
      name: 'pixel-office-alice',
      findings: [],
      claude: { last: 'timeout', timeouts: 2, lastTimeoutAt: stale },
    }],
  }, now);
  assert.deepEqual(mcpCardFlags(old), { office: false, memory: false });
  const numericStale = summarizeDoctorReport({
    status: 'warn',
    entries: [{
      name: 'pixel-office-alice',
      findings: [],
      claude: { last: 'timeout', timeouts: 2, lastTimeoutAt: now - 4 * 24 * 60 * 60 * 1000 },
    }],
  }, now);
  assert.deepEqual(mcpCardFlags(numericStale), { office: false, memory: false });
  const numericRecent = summarizeDoctorReport({
    status: 'warn',
    entries: [{
      name: 'pixel-office-alice',
      findings: [],
      claude: { last: 'timeout', timeouts: 2, lastTimeoutAt: now - 60_000 },
    }],
  }, now);
  assert.deepEqual(mcpCardFlags(numericRecent), { office: true, memory: false });
});

test('repair notes a copy the CLI left in place, and does not claim a reload when nothing was deleted', () => {
  const summary = summarizeDoctorReport({
    status: 'warn',
    entries: [],
    repaired: [],
    repairSkipped: [{ dir: '/cache/one', reason: 'in use by process 42; try again later' }],
  });
  assert.equal(summary.ok && summary.skipped, 1);
  const note = repairedNote(summary);
  assert.match(note, /in use by process 42/);
  assert.equal(note.includes('Nothing needed deleting'), false);
  assert.equal(note.includes('Reload'), false);
  const none = repairedNote({ ok: true, status: 'warn', problems: [], repairable: false, checked: 0, checkedAt: 1, repaired: 0 });
  assert.match(none, /Nothing needed deleting/);
  assert.equal(none.includes('Reload'), false);
  const deleted = repairedNote({ ok: true, status: 'ok', problems: [], repairable: false, checked: 1, checkedAt: 1, repaired: 1 });
  assert.match(deleted, /Reload the window/);
});

test('lines before the JSON are ignored, including a brace on an earlier line', async () => {
  const calls: Call[] = [];
  const noisy = await runMcpDoctor(dir, { force: true }, deps(fakeExec([
    { stdout: 'npm warn config {x}\n' + JSON.stringify(OK_REPORT) + '\n' },
  ], calls)));
  assert.equal(noisy.ok && noisy.status, 'ok');
  const pretty = JSON.stringify({ ...OK_REPORT, entries: [{ name: 'memory', findings: [] }] }, null, 2);
  const spaced = await runMcpDoctor(dir, { force: true }, deps(fakeExec([
    { stdout: 'npm warn config {x}\n' + pretty + '\n' },
  ], calls)));
  assert.equal(spaced.ok && spaced.checked, 1);
});

test('a PATH CLI older than mcp doctor is not spawned again; unknown option falls back once', async () => {
  assert.equal(MCP_DOCTOR_MIN_VERSION, '1.10.21');
  const calls: Call[] = [];
  let runs = 0;
  let mtime = 1;
  const exec = fakeExec([
    { stdout: '1.4.139\n' },
    { stdout: '1.10.20\n' },
    { stdout: MCP_DOCTOR_MIN_VERSION + '\n' },
    { stderr: "error: unknown option '--json'\n", err: Object.assign(new Error('old'), { code: 1 }) },
    { stdout: '1.4.139\n' },
  ], calls);
  const d = deps(exec, {
    resolve: () => ({ cmd: '/usr/bin/autodev', prefix: [], via: 'path' as const }),
    inProcessFallback: true,
    inProcess: async () => { runs += 1; return REPORT; },
    statMtime: () => mtime,
  });
  const old = await runMcpDoctor(dir, { force: true }, d);
  assert.equal(old.ok && old.status, 'error');
  assert.equal(runs, 1);
  assert.deepEqual(calls.map((c) => c.args[0]), ['--version'], 'the old CLI was not asked to doctor');
  const again = await runMcpDoctor(dir, { force: true }, d);
  assert.equal(again.ok && again.status, 'error');
  assert.equal(calls.length, 1, 'same path and version is not spawned again');
  assert.equal(runs, 2);

  mtime = 2;
  const almost = await runMcpDoctor(dir, { force: true }, d);
  assert.equal(almost.ok, true);
  assert.equal(calls.length, 2, '1.10.20 has mcp but not the doctor, so it is still not spawned');
  assert.equal(calls[1].args[0], '--version');

  mtime = 3;
  const lied = await runMcpDoctor(dir, { force: true }, d);
  assert.equal(lied.ok && lied.status, 'error');
  assert.equal(runs, 4);
  assert.equal(calls.length, 4, 'a new-enough version is tried once');
  assert.ok(calls[3].args.includes('doctor'));
  assert.ok(calls[3].args.includes('--json'));
  const cached = await runMcpDoctor(dir, { force: true }, d);
  assert.equal(cached.ok, true);
  assert.equal(calls.length, 4, 'unknown option is cached for that path and version');
  assert.equal(runs, 5);

  mtime = 4;
  await runMcpDoctor(dir, { force: true }, d);
  assert.equal(calls.length, 5);
  assert.equal(calls[4].args[0], '--version');
  assert.equal(runs, 6, 'a replaced binary is read again, and an old version still skips doctor');
});

test('unknown command from a PATH CLI is no doctor, and the repair dialog does not hold the panel busy', async () => {
  const calls: Call[] = [];
  let runs = 0;
  const summary = await runMcpDoctor(dir, { force: true }, deps(fakeExec([
    { stdout: 'not a version\n' },
    { stdout: "error: unknown command 'doctor'\n", err: Object.assign(new Error('x'), { code: 1 }) },
  ], calls), {
    resolve: () => ({ cmd: '/opt/autodev', prefix: [], via: 'path' as const }),
    inProcessFallback: true,
    inProcess: async () => { runs += 1; return OK_REPORT; },
    statMtime: () => 7,
  }));
  assert.equal(summary.ok && summary.status, 'ok');
  assert.equal(runs, 1);
  assert.equal(calls.length, 2);
  await runMcpDoctor(dir, { force: true }, deps(fakeExec([], calls), {
    resolve: () => ({ cmd: '/opt/autodev', prefix: [], via: 'path' as const }),
    inProcessFallback: true,
    inProcess: async () => { runs += 1; return OK_REPORT; },
    statMtime: () => 7,
  }));
  assert.equal(calls.length, 2, 'the PATH CLI is not spawned on the next check');
  assert.equal(runs, 2);

  const repairable = summarizeDoctorReport(REPORT, 1);
  let repairs = 0;
  let busy = false;
  let release: (answer: string | undefined) => void = () => {};
  const pending = offerRepair({
    summary: repairable,
    ask: (headline, options) => {
      assert.equal(options.modal, true);
      assert.equal(busy, false, 'the panel was busy while the dialog was open');
      assert.equal(headline.includes(KEY_BODY), false);
      return new Promise((resolve) => { release = resolve; });
    },
    busy: () => busy,
    sameFolder: () => true,
    repair: async () => { repairs += 1; },
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(repairs, 0);
  // Check again while the dialog is open: the panel is not stuck.
  busy = true;
  release('Repair');
  await pending;
  assert.equal(repairs, 0, 'a busy panel means the click already started the work');

  busy = false;
  await offerRepair({
    summary: repairable,
    ask: async (_headline, options) => { assert.equal(options.modal, true); return 'Repair'; },
    busy: () => busy,
    sameFolder: () => true,
    repair: async () => { repairs += 1; },
  });
  assert.equal(repairs, 1);
  assert.equal(acceptPanelCommand('repair', repairable), 'repair');
  assert.equal(acceptPanelCommand('repair', summarizeDoctorReport(OK_REPORT)), null);
  assert.equal(acceptPanelCommand('repair', null), null);
  assert.equal(acceptPanelCommand('recheck', null), 'recheck');
  assert.equal(acceptPanelCommand('rm', repairable), null);
});

test('a finished check notifies the sidebar once', async () => {
  const seen: string[] = [];
  onMcpDoctorResult((folder, summary) => { seen.push(`${folder}:${summary.ok}`); });
  await runMcpDoctor(dir, { force: true }, deps(fakeExec([{ stdout: JSON.stringify(OK_REPORT) }], [])));
  await runMcpDoctor(dir, {}, deps(fakeExec([], [])));
  assert.equal(seen.length, 1);
});

test('ordinary names, rm paths, and code: 1 stay; each secret shape is masked', () => {
  const jwt = 'eyJ' + 'h'.repeat(12) + '.eyJ' + 'i'.repeat(12) + '.' + 'j'.repeat(12);
  const env = `FOO_API_KEY=${LONG_BODY} BAR_TOKEN=${LONG_BODY} Z_SECRET=${LONG_BODY} DB_PASSWORD=${LONG_BODY}`;
  const json = `{"apiKey":"${LONG_BODY}","token":"${LONG_BODY}","password":"pw-${LONG_BODY}"}`;
  const header = `X-Api-Key: ${LONG_BODY}\nAuthorization: Bearer ${LONG_BODY}`;
  const url = `https://alice:${LONG_BODY}@example.com/desk-booking`;
  const rm = "rm -rf '/home/dev/desk-booking/task-master-ai'";
  const rmSecret = `rm -rf '/tmp/desk-booking/${'sk-' + LONG_BODY}'`;
  const blob = [env, json, header, url, jwt, rm, rmSecret].join('\n');
  const out = scrubDoctorText(blob);
  for (const secret of [LONG_BODY, jwt, 'pw-' + LONG_BODY]) {
    assert.equal(out.includes(secret), false, secret.slice(0, 12));
  }
  assert.match(out, /FOO_API_KEY=REDACTED/);
  assert.match(out, /"apiKey":"REDACTED"/);
  assert.match(out, /"token":"REDACTED"/);
  assert.match(out, /X-Api-Key: REDACTED/);
  assert.match(out, /Bearer REDACTED_BEARER/);
  assert.match(out, /https:\/\/alice:\*\*\*@example.com\/desk-booking/);
  assert.match(out, /eyJ\.REDACTED\.JWT/);
  assert.match(out, /rm -rf '\/home\/dev\/desk-booking\/task-master-ai'/);
  assert.match(out, /rm -rf '\/tmp\/desk-booking\//);
  assert.equal(out.includes('sk-' + LONG_BODY), false);
  assert.equal(scrubDoctorText('code: 1'), 'code: 1');
});

test('a stale lastError with no lastAt is not a recent connection failure', () => {
  const now = Date.parse('2026-12-22T12:00:00Z');
  const stale = summarizeDoctorReport({
    status: 'warn',
    entries: [{
      name: 'pixel-office-alice',
      findings: [],
      claude: { last: 'unknown', timeouts: 0, lastError: 'connect failed years ago' },
    }],
  }, now);
  assert.equal(stale.ok && stale.connections?.[0].failed, true);
  assert.deepEqual(mcpCardFlags(stale), { office: false, memory: false });
});

test('passive failures back off, double, cap, and reset after a success', async () => {
  assert.equal(MCP_BACKOFF_BASE_MS, 60_000);
  assert.equal(MCP_BACKOFF_MAX_MS, 30 * 60_000);
  let clock = 5_000_000;
  const calls: Call[] = [];
  const boom = { stderr: 'boom\n', err: Object.assign(new Error('x'), { code: 1 }) };
  const exec = fakeExec([
    boom, boom, { stdout: JSON.stringify(OK_REPORT) }, boom, boom,
  ], calls);
  const d = deps(exec, { now: () => clock });
  assert.equal((await runMcpDoctor(dir, {}, d)).ok, false);
  clock += MCP_BACKOFF_BASE_MS - 1;
  await runMcpDoctor(dir, {}, d);
  assert.equal(calls.length, 1, 'the first failure is held for a minute');
  clock += 2;
  assert.equal((await runMcpDoctor(dir, {}, d)).ok, false);
  assert.equal(calls.length, 2);
  clock += MCP_BACKOFF_BASE_MS * 2 - 1;
  await runMcpDoctor(dir, {}, d);
  assert.equal(calls.length, 2, 'the second failure doubles the wait');
  clock += 2;
  assert.equal((await runMcpDoctor(dir, {}, d)).ok, true);
  assert.equal(calls.length, 3);
  clock += DOCTOR_TTL_MS + 1;
  assert.equal((await runMcpDoctor(dir, {}, d)).ok, false);
  clock += MCP_BACKOFF_BASE_MS - 1;
  await runMcpDoctor(dir, {}, d);
  assert.equal(calls.length, 4, 'a success starts the wait over at one minute');
  forgetMcpDoctor(dir);
  await runMcpDoctor(dir, {}, d);
  assert.equal(calls.length, 5, 'a file change forgets the backoff and checks again');
});

test('passive backoff stops doubling at 30 minutes', async () => {
  let clock = 1_000_000;
  const calls: Call[] = [];
  const boom = { stderr: 'boom\n', err: Object.assign(new Error('x'), { code: 1 }) };
  const exec = fakeExec(Array.from({ length: 12 }, () => boom), calls);
  const d = deps(exec, { now: () => clock });
  let hold = 0;
  for (let i = 0; i < 8; i++) {
    assert.equal((await runMcpDoctor(dir, {}, d)).ok, false);
    const next = hold === 0 ? MCP_BACKOFF_BASE_MS : Math.min(hold * 2, MCP_BACKOFF_MAX_MS);
    clock += next - 1;
    const before = calls.length;
    await runMcpDoctor(dir, {}, d);
    assert.equal(calls.length, before, `still held at step ${i}`);
    clock += 2;
    hold = next;
  }
  assert.equal(hold, MCP_BACKOFF_MAX_MS);
  assert.equal(calls.length, 8);
});

test('version probe waits 10s and a timeout still falls back to the bundled doctor', async () => {
  assert.equal(CLI_VERSION_PROBE_MS, 10_000);
  const calls: Call[] = [];
  let runs = 0;
  const summary = await runMcpDoctor(dir, { force: true }, deps(fakeExec([
    { hang: true },
    { stderr: "error: unknown command 'doctor'\n", err: Object.assign(new Error('old'), { code: 1 }) },
  ], calls), {
    resolve: () => ({ cmd: '/usr/bin/autodev', prefix: [], via: 'path' as const }),
    inProcessFallback: true,
    inProcess: async () => { runs += 1; return OK_REPORT; },
    statMtime: () => 11,
    versionProbeMs: 40,
  }));
  assert.equal(summary.ok && summary.status, 'ok');
  assert.equal(runs, 1, 'a version probe that times out still falls back');
  assert.equal(calls[0].args[0], '--version');
  assert.ok(calls.some((call) => call.args.includes('doctor')));
});

test('the bundled full check runs in a child process, not in this one', async () => {
  const script = join(dir, 'doctor-worker.js');
  const pidFile = join(dir, 'child.pid');
  writeFileSync(script, `
    const req = JSON.parse(process.argv[2]);
    if (!req.full) { process.stdout.write(JSON.stringify({ error: 'not a full check' })); process.exit(0); }
    require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
    process.stdout.write(JSON.stringify({ status: 'ok', entries: [{ name: 'task-master-ai', findings: [] }] }));
  `);
  const calls: Call[] = [];
  const summary = await runMcpDoctor(dir, { full: true, force: true }, deps(fakeExec([], calls), {
    resolve: () => null,
    inProcessFallback: true,
    workerPath: script,
  }));
  assert.equal(calls.length, 0, 'no CLI was spawned');
  assert.equal(summary.ok && summary.checked, 1);
  assert.equal(summary.ok && summary.problems.length, 0);
  const childPid = Number(readFileSync(pidFile, 'utf8'));
  assert.notEqual(childPid, process.pid);
  assert.equal(bundledDoctorWorker({
    extensionPath: dir,
    fileExists: (p) => p === join(dir, 'out', 'mcpDoctorWorker.bundle.js'),
  }), join(dir, 'out', 'mcpDoctorWorker.bundle.js'));
});

test('a child that prints the report and then hangs is stopped, and the report is kept', async () => {
  const script = join(dir, 'doctor-print-hang.js');
  const pidFile = join(dir, 'print-hang.pid');
  writeFileSync(script, `
    require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
    process.stdout.write(JSON.stringify({ status: 'ok', entries: [{ name: 'task-master-ai', findings: [] }] }));
    setInterval(() => {}, 1000);
  `);
  const pending = runMcpDoctor(dir, { full: true, force: true }, deps(fakeExec([], []), {
    resolve: () => null,
    inProcessFallback: true,
    workerPath: script,
    timeoutMs: 2_000,
  }));
  try {
    const summary = await pending;
    assert.equal(summary.ok && summary.status, 'ok');
    assert.equal(summary.ok && summary.checked, 1);
    assert.equal(summary.ok && summary.problems.length, 0);
    const childPid = Number(readFileSync(pidFile, 'utf8'));
    assert.notEqual(childPid, process.pid);
    assert.ok(killed.includes(childPid));
  } finally {
    for (const pid of killed) {
      if (pid) { try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ } }
    }
  }
});

test('a hung bundled check is killed, and the repair modal is once per finding', async () => {
  const script = join(dir, 'doctor-hang.js');
  writeFileSync(script, 'setInterval(() => {}, 1000);\n');
  const pending = runMcpDoctor(dir, { full: true, force: true }, deps(fakeExec([], []), {
    resolve: () => null,
    inProcessFallback: true,
    workerPath: script,
    timeoutMs: 80,
  }));
  try {
    const summary = await pending;
    assert.equal(summary.ok, false);
    if (!summary.ok) { assert.match(summary.error, /took too long/); }
    assert.ok(killed.length >= 1);
  } finally {
    for (const pid of killed) {
      if (pid) { try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ } }
    }
  }

  const repairable = summarizeDoctorReport(REPORT, 1);
  const first = repairPromptDecision('', '/work', repairable);
  assert.equal(first.prompt, true);
  assert.equal(repairPromptKey('/work', repairable), first.key);
  assert.notEqual(repairPromptKey('/other', repairable), first.key);
  const again = repairPromptDecision(first.key, '/work', repairable);
  assert.equal(again.prompt, false, 'Check again does not open the modal for the same finding');
  assert.equal(again.key, first.key);
  const fixed = repairPromptDecision(first.key, '/work', summarizeDoctorReport(OK_REPORT, 2));
  assert.equal(fixed.prompt, false);
  assert.equal(fixed.key, '');
  assert.equal(repairPromptDecision('', '/work', repairable).prompt, true);
});

test('require(esm) is enabled only for a host Node that still needs the flag', () => {
  assert.equal(requireEsmLaunchOptions('20.18.3', undefined, undefined), '--experimental-require-module');
  assert.equal(
    requireEsmLaunchOptions('20.18.3', undefined, '--max-old-space-size=512'),
    '--max-old-space-size=512 --experimental-require-module',
  );
  assert.equal(requireEsmLaunchOptions('20.18.3', undefined, '--experimental-require-module'), '--experimental-require-module');
  assert.equal(requireEsmLaunchOptions('20.18.3', undefined, '--no-experimental-require-module'), '--no-experimental-require-module');
  assert.equal(requireEsmLaunchOptions('22.11.0', false, undefined), '--experimental-require-module');
  assert.equal(requireEsmLaunchOptions('20.19.0', true, undefined), undefined);
  assert.equal(requireEsmLaunchOptions('22.12.0', true, 'existing'), 'existing');
  assert.equal(requireEsmLaunchOptions('22.24.0', true, undefined), undefined);
  assert.equal(requireEsmLaunchOptions('18.20.8', undefined, undefined), undefined);
});

test('VS Code 1.99 Node launches the on-disk CLI with require(esm) enabled', async () => {
  const seen: Array<Record<string, unknown>> = [];
  const exec = ((_c: string, _a: string[], o: { env: Record<string, unknown> }, cb: (e: unknown, out: string, err: string) => void) => {
    seen.push(o.env); setTimeout(() => cb(null, JSON.stringify({ status: 'ok', entries: [], findings: [] }), ''), 0); return { pid: 1 };
  }) as unknown as typeof execFile;
  await runMcpDoctor(dir, { force: true }, {
    execFile: exec, electron: true, execPath: '/opt/code/code', inProcessFallback: false,
    nodeVersion: '20.18.3', requireModule: false,
    resolve: () => ({ cmd: '/opt/code/code', prefix: ['/b/autodev.js'], via: 'bundled' as const }),
    env: { PATH: '/usr/bin', NODE_OPTIONS: '--max-old-space-size=512' },
  });
  assert.equal(seen[0]?.ELECTRON_RUN_AS_NODE, '1');
  assert.equal(seen[0]?.NODE_OPTIONS, '--max-old-space-size=512 --experimental-require-module');
});

test('a current Node does not add a require(esm) flag', async () => {
  const seen: Array<Record<string, unknown>> = [];
  const exec = ((_c: string, _a: string[], o: { env: Record<string, unknown> }, cb: (e: unknown, out: string, err: string) => void) => {
    seen.push(o.env); setTimeout(() => cb(null, JSON.stringify({ status: 'ok', entries: [], findings: [] }), ''), 0); return { pid: 1 };
  }) as unknown as typeof execFile;
  await runMcpDoctor(dir, { force: true }, {
    execFile: exec, electron: true, execPath: '/opt/code/code', inProcessFallback: false,
    nodeVersion: '22.24.0', requireModule: true,
    resolve: () => ({ cmd: '/opt/code/code', prefix: ['/b/autodev.js'], via: 'bundled' as const }),
    env: { PATH: '/usr/bin' },
  });
  assert.equal(seen[0]?.ELECTRON_RUN_AS_NODE, '1');
  assert.equal(seen[0]?.NODE_OPTIONS, undefined);
});

test('ERR_REQUIRE_ESM from the on-disk CLI falls back to the bundled doctor', async () => {
  const calls: Call[] = [];
  let inProcessRuns = 0;
  const result = await runMcpDoctor(dir, { force: true }, deps(fakeExec([
    {
      stderr: "Error [ERR_REQUIRE_ESM]: require() of ES Module /dep/domutils/dist/index.js from /dep/htmlparser2/dist/commonjs/index.js not supported.\n",
      err: Object.assign(new Error('x'), { code: 1 }),
    },
  ], calls), {
    inProcessFallback: true,
    inProcess: async () => { inProcessRuns += 1; return OK_REPORT; },
  }));
  assert.equal(result.ok, true);
  assert.equal(inProcessRuns, 1);
  assert.equal(calls.length, 1);
});

test('inside Electron a node-run CLI gets ELECTRON_RUN_AS_NODE', async () => {
  const seen: Array<Record<string, unknown>> = [];
  const exec = ((_c: string, _a: string[], o: { env: Record<string, unknown> }, cb: (e: unknown, out: string, err: string) => void) => {
    seen.push(o.env); setTimeout(() => cb(null, JSON.stringify({ status: 'ok', entries: [], findings: [] }), ''), 0); return { pid: 1 };
  }) as unknown as typeof execFile;
  await runMcpDoctor(dir, { force: true }, {
    execFile: exec, electron: true, execPath: '/opt/code/code', inProcessFallback: false,
    resolve: () => ({ cmd: '/opt/code/code', prefix: ['/b/autodev.js'], via: 'bundled' as const }), env: { PATH: '/usr/bin' },
  });
  assert.equal(seen[0]?.ELECTRON_RUN_AS_NODE, '1');
});
