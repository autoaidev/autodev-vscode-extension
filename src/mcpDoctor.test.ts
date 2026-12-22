// The extension's MCP setup check. It runs the CLI's `mcp doctor --json` in a
// child (mocked here), falls back to the bundled library when that CLI has no
// doctor, owns the timeout, and reuses an answer until the folder's MCP files
// change or the user asks again. The panel offers Repair only for a repairable
// finding and never turns a shell string from the report into a button.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import {
  DOCTOR_TTL_MS,
  codeSpans,
  doctorView,
  forgetMcpDoctor,
  formatDoctorText,
  mcpCardFlags,
  mcpDoctorPanelHtml,
  onMcpDoctorResult,
  reapMcpDoctors,
  repairedNote,
  renderMcpDoctorBody,
  resetMcpDoctorForTests,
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
  files.add('/ext/../autodev-cli/bin/autodev.js');
  // path.join collapses ../ so the sibling path is /autodev-cli/bin/autodev.js
  files.add('/autodev-cli/bin/autodev.js');
  assert.equal(resolveAutodevCli({ ...base, env: { PATH: '' } })?.via, 'bundled');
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

test('a finished check notifies the sidebar once', async () => {
  const seen: string[] = [];
  onMcpDoctorResult((folder, summary) => { seen.push(`${folder}:${summary.ok}`); });
  await runMcpDoctor(dir, { force: true }, deps(fakeExec([{ stdout: JSON.stringify(OK_REPORT) }], [])));
  await runMcpDoctor(dir, {}, deps(fakeExec([], [])));
  assert.equal(seen.length, 1);
});
