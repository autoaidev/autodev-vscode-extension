// ---------------------------------------------------------------------------
// MCP doctor — will this folder's AutoDev and npx MCP servers start?
//
// The check is the CLI's `autodev mcp doctor` (autodev-cli 1.10.21+). The
// extension resolves that CLI the same way it already resolves executables
// and the bundled library:
//   1. AUTODEV_CLI_JS, when that file exists (an explicit override)
//   2. the autodev-cli package this extension already imports
//      (node_modules/autodev-cli, or the sibling checkout), run with node
//   3. `autodev` on disk via detectBinPath — the sidebar's binary resolver
//   4. the bundled `autodev-cli/mcp-doctor` module in this process, when no
//      file is on disk (a published VSIX has no autodev.js) or the file that
//      was found is too old to have the command
//
// The doctor runs in a child when a CLI file exists, so its probes are not
// the extension host's. This module owns the timeout and kills that child
// (the CLI reaps its own probes on SIGTERM). `--repair` is the only command
// the Repair button runs. A shell string in the report is shown, never run.
// Nothing secret is kept: the CLI masks its report, and every string we show
// from a failure is scrubbed again.
//
// vscode-free. node --test drives it with a mocked CLI.
// ---------------------------------------------------------------------------

import { execFile as nodeExecFile, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  killMcpDoctorProbes,
  repairMcpDoctor,
  runMcpDoctor as runBundledMcpDoctor,
} from 'autodev-cli/mcp-doctor';
import { detectBinPath } from './binDetect';

export type DoctorStatus = 'ok' | 'warn' | 'error';

export interface DoctorProblem {
  status: 'warn' | 'error';
  /** The MCP server it is about. Absent when it is the machine (node, an old global autodev). */
  server?: string;
  reason: string;
  fix?: string;
  /** Shown for the user to copy. Never executed. */
  command?: string;
  /** The doctor's own `--repair` fixes this one. */
  repairable?: boolean;
}

export type DoctorSummary =
  | { ok: true; status: DoctorStatus; problems: DoctorProblem[]; repairable: boolean; checked: number; checkedAt: number; repaired?: number }
  | { ok: false; unavailable?: boolean; error: string; checkedAt?: number };

export interface DoctorRunOptions {
  /** The explicit "Check MCP setup": also run AutoDev's own CLI with --version. */
  full?: boolean;
  /** Delete idle, incomplete autodev-cli installs in the user's npx cache, then check again. */
  repair?: boolean;
  /** Ignore a cached answer. */
  force?: boolean;
}

export interface ResolvedCli {
  /** The executable: node, or the autodev binary. */
  cmd: string;
  /** Arguments before `mcp doctor`. The script path when cmd is node. */
  prefix: string[];
  via: 'env' | 'bundled' | 'path';
}

export interface DoctorDeps {
  execFile?: typeof nodeExecFile;
  /** Kill the CLI process (and, on a best-effort basis, its probes). */
  killTree?: (pid: number | undefined) => void;
  /** Where `mcp doctor` is. Default: resolveAutodevCli against this process. */
  resolve?: () => ResolvedCli | null;
  /**
   * Bundled library, used when no CLI file exists or the file has no doctor.
   * Default: `autodev-cli/mcp-doctor` in-process.
   */
  inProcess?: (dir: string, opts: { full: boolean; repair: boolean }) => Promise<unknown>;
  /** Skip the bundled library (tests that only exercise the child process). */
  inProcessFallback?: boolean;
  now?: () => number;
  /** How long to wait for the CLI. Default: 90s passive, 180s for a full check or a repair. */
  timeoutMs?: number;
  /** Extension install directory, for the bundled autodev-cli package. */
  extensionPath?: string;
  platform?: NodeJS.Platform;
  homedir?: string;
  env?: NodeJS.ProcessEnv;
  execPath?: string;
  fileExists?: (p: string) => boolean;
}

type Finding = { status?: unknown; reason?: unknown; fix?: unknown; command?: unknown; repairable?: unknown };

const SECRET_SHAPE = /(?:agt_|pat_|sk-|ghp_|gho_|ghs_|ghu_|ghr_|github_pat_|xox[abp]-|glpat-|AKIA)[A-Za-z0-9._-]{6,}|Bearer\s+\S+/gi;

/** Replace token-shaped substrings. The doctor already masks its JSON; this covers a crash log. */
export function scrubDoctorText(text: string): string {
  return text.replace(SECRET_SHAPE, '***');
}

function asProblem(f: Finding, server?: string): DoctorProblem | null {
  if ((f.status !== 'warn' && f.status !== 'error') || typeof f.reason !== 'string' || !f.reason.trim()) { return null; }
  const reason = scrubDoctorText(f.reason);
  const problem: DoctorProblem = {
    status: f.status,
    ...(server ? { server: scrubDoctorText(server) } : {}),
    reason,
  };
  if (typeof f.fix === 'string' && f.fix.trim()) { problem.fix = scrubDoctorText(f.fix); }
  if (typeof f.command === 'string' && f.command.trim()) { problem.command = scrubDoctorText(f.command); }
  if (f.repairable === true) { problem.repairable = true; }
  return problem;
}

/** The CLI's JSON report → what the UI shows. Problems first, errors before warnings. */
export function summarizeDoctorReport(report: unknown, now = Date.now()): DoctorSummary {
  const r = report as { status?: unknown; entries?: unknown; findings?: unknown; repaired?: unknown; error?: unknown } | null;
  if (!r || typeof r !== 'object') { return { ok: false, error: 'The MCP check gave no answer.' }; }
  if (typeof r.error === 'string') { return { ok: false, error: scrubDoctorText(r.error).slice(0, 300) }; }
  if (r.status !== 'ok' && r.status !== 'warn' && r.status !== 'error') {
    return { ok: false, error: 'The MCP check gave an answer this extension does not understand.' };
  }
  const problems: DoctorProblem[] = [];
  const entries = Array.isArray(r.entries) ? r.entries as Array<{ name?: unknown; findings?: unknown }> : [];
  for (const entry of entries) {
    const name = typeof entry.name === 'string' ? entry.name : undefined;
    for (const finding of Array.isArray(entry.findings) ? entry.findings as Finding[] : []) {
      const problem = asProblem(finding, name);
      if (problem) { problems.push(problem); }
    }
  }
  for (const finding of Array.isArray(r.findings) ? r.findings as Finding[] : []) {
    const problem = asProblem(finding);
    if (problem) { problems.push(problem); }
  }
  problems.sort((a, b) => (a.status === b.status ? 0 : a.status === 'error' ? -1 : 1));
  const repaired = Array.isArray(r.repaired) ? r.repaired.length : undefined;
  return {
    ok: true,
    status: r.status,
    problems,
    repairable: problems.some((p) => p.repairable),
    checked: entries.length,
    checkedAt: now,
    ...(repaired !== undefined ? { repaired } : {}),
  };
}

/**
 * Which sign-in card should offer "Check MCP setup".
 * An error with no server name is the machine (node, a global autodev) and blocks both.
 * Any other error still shows on the Pixel Office card, the one that is always visible.
 */
export function mcpCardFlags(summary: DoctorSummary | null): { office: boolean; memory: boolean } {
  if (!summary?.ok || summary.status !== 'error') { return { office: false, memory: false }; }
  let office = false;
  let memory = false;
  let other = false;
  for (const problem of summary.problems) {
    if (problem.status !== 'error') { continue; }
    const name = (problem.server ?? '').toLowerCase();
    if (!name) { office = true; memory = true; continue; }
    if (name.includes('pixel-office')) { office = true; }
    else if (name.includes('synthetic') || name.includes('synthmem')) { memory = true; }
    else { other = true; }
  }
  if (!office && !memory && (other || summary.problems.length === 0)) { office = true; }
  return { office, memory };
}

export interface DoctorView {
  tone: 'ok' | 'warn' | 'error';
  headline: string;
  items: DoctorProblem[];
  more: number;
  canRepair: boolean;
}

/**
 * What to show. `quiet` is the sign-in card: say nothing while the servers will
 * start, or when this CLI cannot check. The panel (`quiet: false`) always answers.
 */
export function doctorView(summary: DoctorSummary | null, o: { quiet: boolean; max?: number }): DoctorView | null {
  if (!summary) { return null; }
  if (!summary.ok) {
    if (o.quiet) { return null; }
    const headline = summary.unavailable
      ? 'This AutoDev install cannot check the MCP setup yet.'
      : `The MCP check did not finish: ${summary.error}`;
    return { tone: 'warn', headline, items: [], more: 0, canRepair: false };
  }
  if (summary.status === 'ok' || summary.problems.length === 0) {
    if (o.quiet) { return null; }
    const headline = summary.checked
      ? `The MCP servers here will start (${summary.checked} checked).`
      : 'No AutoDev or npx MCP servers to check here.';
    return { tone: 'ok', headline, items: [], more: 0, canRepair: false };
  }
  const max = o.max ?? 8;
  const errors = summary.problems.filter((p) => p.status === 'error');
  const servers = [...new Set(errors.map((p) => p.server ?? ''))];
  const what = servers.length === 1 && servers[0]
    ? `"${servers[0]}" will not start`
    : servers.length > 1
      ? `${servers.length} MCP servers here will not start`
      : 'The MCP servers here will not start';
  const headline = errors.length
    ? `${what}.${summary.repairable ? ' Repair fixes it.' : ''}`
    : 'The MCP servers here may be slow to start.';
  return {
    tone: errors.length ? 'error' : 'warn',
    headline,
    items: summary.problems.slice(0, max),
    more: Math.max(0, summary.problems.length - max),
    canRepair: summary.repairable,
  };
}

/** After Repair: what changed, in plain words. */
export function repairedNote(summary: DoctorSummary): string {
  if (!summary.ok) { return `The repair did not finish: ${summary.error}`; }
  const n = summary.repaired ?? 0;
  const done = n
    ? `Deleted ${n} broken ${n === 1 ? 'copy' : 'copies'} of AutoDev from the npx cache. npx downloads a fresh one the next time a server starts.`
    : 'Nothing needed deleting.';
  return summary.status === 'error'
    ? `${done} Something is still wrong.`
    : `${done} Reload the window, or reconnect the MCP server, to use it.`;
}

/** Split on `backticks` so the panel can set the code span in mono. Odd indexes are code. */
export function codeSpans(text: string): string[] {
  const parts = text.split('`');
  return parts.length % 2 === 1 ? parts : [text];
}

export function formatDoctorText(summary: DoctorSummary, workspace: string): string {
  const view = doctorView(summary, { quiet: false, max: 50 });
  const lines = [`MCP setup — ${workspace}`];
  if (!view) { return lines.join('\n'); }
  lines.push(view.headline);
  for (const problem of view.items) {
    const where = problem.server ? ` (${problem.server})` : '';
    lines.push(`- ${problem.status}${where}: ${problem.reason}`);
    if (problem.fix) { lines.push(`  fix: ${problem.fix}`); }
    if (problem.command && !problem.repairable) { lines.push(`  run: ${problem.command}`); }
  }
  if (view.more > 0) { lines.push(`…and ${view.more} more.`); }
  if (view.canRepair) { lines.push('Repair deletes only idle, incomplete copies of autodev-cli in the npx cache.'); }
  return lines.join('\n');
}

/** How long a passive answer is reused. An explicit check passes `force`. */
export const DOCTOR_TTL_MS = 30 * 60_000;

const cache = new Map<string, { at: number; p: Promise<DoctorSummary> }>();
const lastRun = new Map<string, Promise<unknown>>();
/** In-process work that the UI has already given up on. The next check waits for it. */
const behind = new Map<string, Promise<void>>();
const running = new Map<ChildProcess, () => void>();
const listeners = new Set<(dir: string, summary: DoctorSummary) => void>();

/** The sidebar re-renders the sign-in cards when a check finishes. */
export function onMcpDoctorResult(fn: (dir: string, summary: DoctorSummary) => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

function notify(dir: string, summary: DoctorSummary): void {
  for (const fn of listeners) {
    try { fn(dir, summary); } catch { /* a listener must not break the check */ }
  }
}

/** Drop cached answers for `dir` (its MCP entries were just written). */
export function forgetMcpDoctor(dir: string): void {
  let resolved = dir;
  try { resolved = path.resolve(dir); } catch { /* keep the raw key */ }
  for (const key of [...cache.keys()]) {
    if (key.slice(2) === resolved) { cache.delete(key); }
  }
}

/** Kill every doctor this module started. Called when the extension deactivates. */
export function reapMcpDoctors(): void {
  for (const [, stop] of [...running]) {
    try { stop(); } catch { /* best effort */ }
  }
  try { killMcpDoctorProbes(); } catch { /* best effort */ }
}

/** Test isolation. Does not belong on the command path. */
export function resetMcpDoctorForTests(): void {
  cache.clear();
  lastRun.clear();
  behind.clear();
  listeners.clear();
  for (const [, stop] of [...running]) {
    try { stop(); } catch { /* best effort */ }
  }
  running.clear();
}

/** `execFile` cannot launch a Windows npm shim (.cmd/.bat) without a shell. */
function spawnable(cmd: string): boolean {
  return !/\.(cmd|bat)$/i.test(cmd);
}

function holdBehind(dir: string, work: Promise<unknown>): void {
  const done = work.then(() => undefined, () => undefined);
  const prev = behind.get(dir) ?? Promise.resolve();
  const next = prev.then(() => done);
  behind.set(dir, next);
  void next.finally(() => { if (behind.get(dir) === next) { behind.delete(dir); } });
}

function cliEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(base)) {
    // An inherited AUTODEV_ATTACHED (or any other AUTODEV_*) would change what the CLI does.
    if (key.startsWith('AUTODEV_')) { continue; }
    env[key] = value;
  }
  return env;
}

function doctorArgv(prefix: readonly string[], dir: string, opts: { full: boolean; repair: boolean }): string[] {
  // A repair re-checks afterwards, so it uses the full check's limits.
  const deep = opts.full || opts.repair;
  return [
    ...prefix,
    'mcp', 'doctor', '--json',
    ...(deep ? ['--timeout', '30', '--deadline', '120'] : ['--no-version-probe', '--deadline', '60']),
    ...(opts.repair ? ['--repair'] : []),
    dir,
  ];
}

/**
 * Locate the CLI. `detectBinPath` is the same resolver the sidebar uses for
 * provider binaries. The bundled package comes first so a published extension
 * checks with the CLI it was built with, not an older `autodev` that happens
 * to be earlier on PATH.
 */
export function resolveAutodevCli(d: {
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  homedir: string;
  fileExists: (p: string) => boolean;
  execPath: string;
  extensionPath?: string;
}): ResolvedCli | null {
  const override = d.env.AUTODEV_CLI_JS;
  if (typeof override === 'string' && override && d.fileExists(override)) {
    return { cmd: d.execPath, prefix: [override], via: 'env' };
  }
  if (d.extensionPath) {
    const bundled = [
      path.join(d.extensionPath, 'node_modules', 'autodev-cli', 'bin', 'autodev.js'),
      path.join(d.extensionPath, '..', 'autodev-cli', 'bin', 'autodev.js'),
    ];
    for (const file of bundled) {
      if (d.fileExists(file)) { return { cmd: d.execPath, prefix: [file], via: 'bundled' }; }
    }
  }
  const bin = detectBinPath('autodev', {
    platform: d.platform,
    env: d.env,
    homedir: d.homedir,
    fileExists: d.fileExists,
  });
  if (bin) { return { cmd: bin, prefix: [], via: 'path' }; }
  return null;
}

function defaultResolve(deps: DoctorDeps): ResolvedCli | null {
  return resolveAutodevCli({
    env: deps.env ?? process.env,
    platform: deps.platform ?? process.platform,
    homedir: deps.homedir ?? os.homedir(),
    fileExists: deps.fileExists ?? ((p) => { try { return fs.existsSync(p); } catch { return false; } }),
    execPath: deps.execPath ?? process.execPath,
    ...(deps.extensionPath ? { extensionPath: deps.extensionPath } : {}),
  });
}

async function defaultInProcess(dir: string, opts: { full: boolean; repair: boolean }): Promise<unknown> {
  const deep = opts.full || opts.repair;
  const libraryOpts = {
    deadlineMs: deep ? 120_000 : 60_000,
    versionProbe: deep,
    probeThirdParty: false,
    ...(deep ? { timeoutMs: 30_000 } : {}),
  };
  try {
    // Static import: esbuild inlines this into extension.bundle.js. A dynamic
    // import() would look the package up at runtime, and a VSIX does not ship it.
    return opts.repair ? await repairMcpDoctor(dir, libraryOpts) : await runBundledMcpDoctor(dir, libraryOpts);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { error: scrubDoctorText(message).slice(0, 300) };
  }
}

function failureText(err: unknown, stderr: string, stdout: string): string {
  const text = scrubDoctorText(`${stderr}\n${stdout}`).trim();
  const line = text.split('\n').map((s) => s.trim()).filter(Boolean).pop();
  if (line) { return line.slice(0, 300); }
  return err ? 'The MCP check failed.' : 'The MCP check gave no answer.';
}

function isUnavailable(stderr: string, stdout: string): boolean {
  return /unknown command|unknown option '--no-version-probe'|too many arguments/i.test(`${stderr}\n${stdout}`);
}

function spawnDoctor(
  resolved: ResolvedCli,
  dir: string,
  opts: { full: boolean; repair: boolean },
  deps: DoctorDeps,
  now: number,
  limit: number,
): Promise<DoctorSummary> {
  const exec = deps.execFile ?? nodeExecFile;
  const killTree = deps.killTree ?? defaultKillTree;
  return new Promise((done) => {
    let settled = false;
    let child: ChildProcess | undefined;
    // Assigned after `finish` closes over it, so it cannot be a const binding.
    const clock: { timer?: ReturnType<typeof setTimeout> } = {};
    const finish = (summary: DoctorSummary): void => {
      if (settled) { return; }
      settled = true;
      if (clock.timer) { clearTimeout(clock.timer); }
      if (child) { running.delete(child); }
      const stamped = summary.ok || summary.checkedAt !== undefined ? summary : { ...summary, checkedAt: now };
      done(stamped);
    };
    const stop = (error: string): void => {
      const pid = child?.pid;
      try { killTree(pid); } catch { /* best effort */ }
      finish({ ok: false, error });
    };
    const args = doctorArgv(resolved.prefix, dir, opts);
    try {
      child = exec(resolved.cmd, args, {
        cwd: dir,
        env: cliEnv(deps.env ?? process.env),
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true,
      }, (err, stdout, stderr) => {
        const out = String(stdout ?? '');
        const errText = String(stderr ?? '');
        const start = out.indexOf('{');
        if (start >= 0) {
          try {
            finish(summarizeDoctorReport(JSON.parse(out.slice(start)), now));
            return;
          } catch { /* not JSON; fall through */ }
        }
        if (isUnavailable(errText, out)) {
          finish({ ok: false, unavailable: true, error: 'This AutoDev CLI has no MCP check yet (it needs a newer CLI).' });
          return;
        }
        // EINVAL: Node refuses a .cmd/.bat without a shell. ENOENT: the file vanished.
        // Neither is a doctor report, so the bundled library may still answer.
        const code = err && typeof err === 'object' && 'code' in err ? (err as { code?: unknown }).code : undefined;
        if (code === 'EINVAL' || code === 'ENOENT') {
          finish({ ok: false, unavailable: true, error: 'This AutoDev CLI could not be started.' });
          return;
        }
        finish({ ok: false, error: failureText(err, errText, out) });
      });
    } catch (err) {
      finish({ ok: false, error: failureText(err, '', '') });
      return;
    }
    // A mock may invoke the callback before execFile returns. The timer would
    // then fire on a check that already finished.
    if (settled || !child) { return; }
    running.set(child, () => stop('The MCP check was stopped.'));
    clock.timer = setTimeout(() => stop('The MCP check took too long and was stopped.'), limit);
  });
}

function defaultKillTree(pid: number | undefined): void {
  if (!pid || pid <= 0) { return; }
  // SIGTERM first: the CLI's handler kills the probes it started (they are
  // detached, so they are not in this process group). SIGKILL is the backstop.
  try { process.kill(pid, 'SIGTERM'); } catch { /* already gone */ }
  const later = setTimeout(() => {
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
  }, 2_000);
  later.unref?.();
}

async function runOnce(dir: string, opts: DoctorRunOptions, deps: DoctorDeps, now: number): Promise<DoctorSummary> {
  const deep = !!(opts.full || opts.repair);
  const limit = deps.timeoutMs ?? (deep ? 180_000 : 90_000);
  const resolved = (deps.resolve ?? (() => defaultResolve(deps)))();
  let spawned: DoctorSummary | undefined;
  if (resolved && spawnable(resolved.cmd)) {
    spawned = await spawnDoctor(resolved, dir, { full: !!opts.full, repair: !!opts.repair }, deps, now, limit);
    if (spawned.ok || !spawned.unavailable) { return spawned; }
  }
  if (deps.inProcessFallback === false) {
    return spawned ?? { ok: false, unavailable: true, error: 'The AutoDev CLI was not found.' };
  }
  const inProcess = deps.inProcess ?? defaultInProcess;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<DoctorSummary>((resolve) => {
    timer = setTimeout(() => {
      try { killMcpDoctorProbes(); } catch { /* best effort */ }
      resolve({ ok: false, error: 'The MCP check took too long and was stopped.', checkedAt: now });
    }, limit);
  });
  // The UI may stop waiting. The library call keeps going (a repair can still
  // delete an npx copy), so the next check on this folder waits for it.
  const work = (async (): Promise<DoctorSummary> => {
    try {
      const report = await inProcess(dir, { full: !!opts.full, repair: !!opts.repair });
      return summarizeDoctorReport(report, now);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { ok: false, error: scrubDoctorText(message).slice(0, 300) || 'The MCP check failed.', checkedAt: now };
    }
  })();
  holdBehind(dir, work);
  const summary = await Promise.race([work, timeout]);
  if (timer) { clearTimeout(timer); }
  return summary;
}

/**
 * Run the doctor for `dir`. Never throws. A missing folder or a relative path
 * is an error string safe to show. Answers are reused until `forgetMcpDoctor`,
 * `force`, a repair, or DOCTOR_TTL_MS.
 */
export function runMcpDoctor(dir: string, opts: DoctorRunOptions = {}, deps: DoctorDeps = {}): Promise<DoctorSummary> {
  const now = deps.now ?? Date.now;
  if (typeof dir !== 'string' || !dir || !path.isAbsolute(dir)) {
    return Promise.resolve({ ok: false, error: 'No folder to check.' });
  }
  const resolvedDir = path.resolve(dir);
  try {
    if (!fs.statSync(resolvedDir).isDirectory()) { throw new Error('not a directory'); }
  } catch {
    return Promise.resolve({ ok: false, error: 'That folder does not exist.' });
  }
  // Repair uses the full check's limits, so it must not be reused as a passive answer.
  const key = `${opts.full || opts.repair ? 'f' : 'q'}:${resolvedDir}`;
  const hit = cache.get(key);
  if (!opts.repair && !opts.force && hit && now() - hit.at < DOCTOR_TTL_MS) { return hit.p; }
  const before = Promise.all([
    lastRun.get(resolvedDir) ?? Promise.resolve(),
    behind.get(resolvedDir) ?? Promise.resolve(),
  ]).then(() => undefined);
  const p = before.catch(() => undefined).then(() => runOnce(resolvedDir, opts, deps, now()));
  lastRun.set(resolvedDir, p);
  void p.finally(() => { if (lastRun.get(resolvedDir) === p) { lastRun.delete(resolvedDir); } });
  // A full check or a repair is newer than a passive answer. Drop that answer
  // so a later redraw cannot put the old card flags back.
  if (opts.full || opts.repair) { cache.delete(`q:${resolvedDir}`); }
  if (opts.repair) { forgetMcpDoctor(resolvedDir); }
  cache.set(key, { at: now(), p });
  void p.then((summary) => {
    if (!summary.ok && !summary.unavailable && cache.get(key)?.p === p) { cache.delete(key); }
    notify(resolvedDir, summary);
  });
  return p;
}

function escHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function textWithCode(text: string): string {
  const parts = codeSpans(text);
  if (parts.length === 1) { return escHtml(text); }
  return parts.map((part, i) => (i % 2 ? `<code>${escHtml(part)}</code>` : escHtml(part))).join('');
}

export interface DoctorPanelState {
  workspace: string;
  phase: 'checking' | 'repairing' | 'ready';
  summary: DoctorSummary | null;
  note?: string;
  extensionVersion?: string;
}

/**
 * The "MCP setup" panel body. No inline style attributes and no script: the
 * document wrapper adds one nonce-d style and one nonce-d script. Repair is a
 * button only when the doctor marked a finding repairable. Other commands are text.
 */
export function renderMcpDoctorBody(state: DoctorPanelState): string {
  const show = (text: string): string => textWithCode(scrubDoctorText(text));
  const version = state.extensionVersion
    ? `<p class="ver">AutoDev extension ${escHtml(state.extensionVersion)}</p>`
    : '';
  const folder = `<p class="folder">${escHtml(scrubDoctorText(state.workspace))}</p>`;
  if (state.phase === 'checking') {
    return `${version}${folder}<p class="status" role="status">Checking whether the MCP servers in this folder will start…</p>`;
  }
  if (state.phase === 'repairing') {
    return `${version}${folder}<p class="status" role="status">Repairing the broken AutoDev copy in the npx cache…</p>`;
  }
  const view = doctorView(state.summary, { quiet: false, max: 20 });
  const tone = view?.tone ?? 'warn';
  const headline = view?.headline ?? 'The MCP check gave no answer.';
  const items = (view?.items ?? []).map((problem) => {
    const where = problem.server ? `<span class="where">${escHtml(scrubDoctorText(problem.server))}: </span>` : '';
    const fix = problem.fix && !problem.repairable ? `<span class="fix">${show(problem.fix)}</span>` : '';
    const command = problem.command && !problem.repairable
      ? `<code class="cmd">${escHtml(scrubDoctorText(problem.command))}</code>`
      : '';
    return `<li class="${problem.status}">${where}${show(problem.reason)}${fix}${command}</li>`;
  }).join('');
  const more = view && view.more > 0 ? `<p class="more">…and ${view.more} more.</p>` : '';
  const note = state.note ? `<p class="note">${escHtml(scrubDoctorText(state.note))}</p>` : '';
  const repair = view?.canRepair
    ? `<button type="button" class="primary" data-action="repair">Repair</button>`
    : '';
  const again = `<button type="button" data-action="recheck">Check again</button>`;
  return `${version}${folder}`
    + `<p class="headline ${tone}" role="status">${escHtml(headline)}</p>`
    + (items ? `<ul>${items}</ul>` : '')
    + more
    + note
    + `<div class="actions">${repair}${again}</div>`
    + `<p class="hint">Repair deletes only idle, incomplete copies of autodev-cli in your npx cache. It does not change MCP config or a global install.</p>`;
}

const PANEL_CSS = `
body{margin:0;padding:16px 20px 28px;color:var(--vscode-foreground);background:var(--vscode-editor-background);font-family:var(--vscode-font-family);font-size:13px;line-height:1.45}
.ver{margin:0 0 4px;color:var(--vscode-descriptionForeground);font-size:11px}
.folder{margin:0 0 12px;color:var(--vscode-descriptionForeground);font-family:var(--vscode-editor-font-family,monospace);font-size:11px;word-break:break-all}
.headline{margin:0 0 10px;font-size:14px;font-weight:600}
.headline.error{color:var(--vscode-errorForeground)}
.headline.warn{color:var(--vscode-editorWarning-foreground)}
.status{margin:8px 0}
ul{margin:0 0 12px;padding:0 0 0 18px}
li{margin:0 0 8px}
li.error{color:var(--vscode-errorForeground)}
.where{font-weight:600}
.fix,.hint,.more,.note{display:block;margin-top:2px;color:var(--vscode-descriptionForeground)}
.note{color:var(--vscode-testing-iconPassed,#388a34)}
code,.cmd{font-family:var(--vscode-editor-font-family,monospace);font-size:11px}
.cmd{display:block;margin-top:2px;word-break:break-all;user-select:text}
.actions{display:flex;flex-wrap:wrap;gap:8px;margin:12px 0}
button{padding:4px 12px;border-radius:2px;border:1px solid var(--vscode-button-border,transparent);background:var(--vscode-button-secondaryBackground);color:var(--vscode-button-secondaryForeground);font:inherit;cursor:pointer}
button.primary{background:var(--vscode-button-background);color:var(--vscode-button-foreground)}
button:focus-visible{outline:1px solid var(--vscode-focusBorder);outline-offset:2px}
.hint{margin:0;font-size:11px}
`;

/** Full webview document. `nonce` must be the CSP nonce; the script only posts repair or recheck. */
export function mcpDoctorPanelHtml(state: DoctorPanelState, nonce: string): string {
  const safeNonce = /^[A-Za-z0-9+/=]+$/.test(nonce) ? nonce : '';
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${safeNonce}'; script-src 'nonce-${safeNonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>MCP setup</title>
<style nonce="${safeNonce}">${PANEL_CSS}</style>
</head>
<body>
${renderMcpDoctorBody(state)}
<script nonce="${safeNonce}">
(function(){
  var vscode = acquireVsCodeApi();
  document.addEventListener('click', function(e){
    var el = e.target && e.target.closest ? e.target.closest('[data-action]') : null;
    if(!el || el.disabled) return;
    var action = el.getAttribute('data-action');
    if(action === 'repair' || action === 'recheck') vscode.postMessage({ command: action });
  });
})();
</script>
</body>
</html>`;
}
