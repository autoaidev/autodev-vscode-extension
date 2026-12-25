// ---------------------------------------------------------------------------
// MCP doctor — will this folder's AutoDev and npx MCP servers start?
//
// The check is the CLI's `autodev mcp doctor` (autodev-cli 1.10.21+). The
// extension resolves that CLI the same way it already resolves executables
// and the bundled library:
//   1. AUTODEV_CLI_JS, when that file exists (an explicit override)
//   2. the autodev-cli package this extension already imports
//      (node_modules/autodev-cli), run with node
//   3. in a published VSIX there is no bundled file. The in-process doctor
//      is the CLI this extension was built with, and it is preferred.
//      `autodev` on PATH is spawned only when its version is new enough
//      (1.10.21+). An older PATH CLI is not spawned. One that answers
//      "unknown option" or "unknown command" is remembered for that path
//      and version, so the passive check does not start it again.
//   4. the bundled `autodev-cli/mcp-doctor` module, in a child process
//      (`mcpDoctorWorker`), when no usable CLI file was chosen. That module
//      is never called on the extension host's main thread.
//
// The doctor runs in a child either way, so its probes are not the extension
// host's. This module owns the timeout and kills that child (the CLI reaps
// its own probes on SIGTERM). `--repair` is the only command
// the Repair button runs. A shell string in the report is shown, never run.
// Nothing secret is kept: the CLI masks its report, and every string we show
// from a failure is scrubbed again.
//
// vscode-free. node --test drives it with a mocked CLI.
// ---------------------------------------------------------------------------

import { execFile as nodeExecFile, spawn, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { detectBinPath } from './binDetect';
import { redactSecrets } from './redactSecrets';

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

/** Claude's per-server connection record (`entries[].claude`). */
export interface DoctorServerConnection {
  server: string;
  /** `connected`, `timeout`, `failed`, or `unknown`. */
  last: string;
  timeouts: number;
  failed: boolean;
  lastTimeoutAt?: string;
  lastAt?: string;
}

export type DoctorSummary =
  | {
    ok: true;
    status: DoctorStatus;
    problems: DoctorProblem[];
    repairable: boolean;
    checked: number;
    checkedAt: number;
    repaired?: number;
    /** Copies `--repair` left in place (in use, or still being written). */
    skipped?: number;
    skippedReasons?: string[];
    connections?: DoctorServerConnection[];
  }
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
   * Bundled-library stand-in for tests. Production leaves this unset and
   * spawns `mcpDoctorWorker` so the check is not on the extension host.
   */
  inProcess?: (dir: string, opts: { full: boolean; repair: boolean }) => Promise<unknown>;
  /** Skip the bundled library (tests that only exercise the child process). */
  inProcessFallback?: boolean;
  /**
   * Script that runs the bundled doctor off the extension host.
   * Default: `out/mcpDoctorWorker.bundle.js` next to the extension.
   */
  workerPath?: string;
  now?: () => number;
  /** How long to wait for the CLI. Default: 90s passive, 180s for a full check or a repair. */
  timeoutMs?: number;
  /** Extension install directory, for the bundled autodev-cli package. */
  extensionPath?: string;
  /** mtime of a PATH CLI, so "no doctor" is cached per path and version. */
  statMtime?: (p: string) => number;
  /** `autodev --version` limit. Default: {@link CLI_VERSION_PROBE_MS}. */
  versionProbeMs?: number;
  platform?: NodeJS.Platform;
  homedir?: string;
  env?: NodeJS.ProcessEnv;
  execPath?: string;
  /** Running inside Electron (VS Code). Default: !!process.versions.electron. */
  electron?: boolean;
  fileExists?: (p: string) => boolean;
  /**
   * Node version of the process that runs a script (`execPath`).
   * Default: this process. Tests use it to stand in for an older extension host.
   */
  nodeVersion?: string;
  /** Whether that Node can already require() an ES module. Default: this process. */
  requireModule?: boolean;
}

type Finding = { status?: unknown; reason?: unknown; fix?: unknown; command?: unknown; repairable?: unknown };

/** Replace token-shaped substrings. The doctor already masks its JSON; this covers a crash log. */
export function scrubDoctorText(text: string): string {
  return redactSecrets(text);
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
  const r = report as { status?: unknown; entries?: unknown; findings?: unknown; repaired?: unknown; repairSkipped?: unknown; error?: unknown } | null;
  if (!r || typeof r !== 'object') { return { ok: false, error: 'The MCP check gave no answer.' }; }
  if (typeof r.error === 'string') { return { ok: false, error: scrubDoctorText(r.error).slice(0, 300) }; }
  if (r.status !== 'ok' && r.status !== 'warn' && r.status !== 'error') {
    return { ok: false, error: 'The MCP check gave an answer this extension does not understand.' };
  }
  const problems: DoctorProblem[] = [];
  const connections: DoctorServerConnection[] = [];
  const entries = Array.isArray(r.entries) ? r.entries as Array<{ name?: unknown; findings?: unknown; claude?: unknown }> : [];
  for (const entry of entries) {
    const name = typeof entry.name === 'string' ? entry.name : undefined;
    for (const finding of Array.isArray(entry.findings) ? entry.findings as Finding[] : []) {
      const problem = asProblem(finding, name);
      if (problem) { problems.push(problem); }
    }
    const connection = asConnection(entry);
    if (connection) { connections.push(connection); }
  }
  for (const finding of Array.isArray(r.findings) ? r.findings as Finding[] : []) {
    const problem = asProblem(finding);
    if (problem) { problems.push(problem); }
  }
  problems.sort((a, b) => (a.status === b.status ? 0 : a.status === 'error' ? -1 : 1));
  const repaired = Array.isArray(r.repaired) ? r.repaired.length : undefined;
  const skippedReasons = repairSkipReasons(r);
  const skipped = skippedReasons ? skippedReasons.length : undefined;
  return {
    ok: true,
    status: r.status,
    problems,
    repairable: problems.some((p) => p.repairable),
    checked: entries.length,
    checkedAt: now,
    ...(repaired !== undefined ? { repaired } : {}),
    ...(skipped !== undefined ? { skipped, ...(skippedReasons?.length ? { skippedReasons } : {}) } : {}),
    ...(connections.length ? { connections } : {}),
  };
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

/** `entries[].claude` from the CLI. Dropped fields here never reach the card. */
function asConnection(entry: { name?: unknown; claude?: unknown }): DoctorServerConnection | null {
  const claude = entry.claude;
  if (!claude || typeof claude !== 'object') { return null; }
  const server = asString(entry.name);
  if (!server) { return null; }
  const c = claude as { last?: unknown; lastTimeoutAt?: unknown; lastAt?: unknown; timeouts?: unknown; lastError?: unknown };
  const last = asString(c.last) ?? 'unknown';
  const timeouts = typeof c.timeouts === 'number' && Number.isFinite(c.timeouts) ? c.timeouts : 0;
  const lastTimeoutAt = asString(c.lastTimeoutAt) ?? (typeof c.lastTimeoutAt === 'number' ? String(c.lastTimeoutAt) : undefined);
  const lastAt = asString(c.lastAt);
  const failed = last === 'failed' || typeof c.lastError === 'string';
  if (last === 'unknown' && timeouts <= 0 && !failed && !lastTimeoutAt) { return null; }
  return {
    server: scrubDoctorText(server),
    last: scrubDoctorText(last),
    timeouts,
    failed,
    ...(lastTimeoutAt ? { lastTimeoutAt: scrubDoctorText(lastTimeoutAt) } : {}),
    ...(lastAt ? { lastAt: scrubDoctorText(lastAt) } : {}),
  };
}

function repairSkipReasons(report: { repairSkipped?: unknown }): string[] | undefined {
  if (!Array.isArray(report.repairSkipped)) { return undefined; }
  const reasons: string[] = [];
  for (const item of report.repairSkipped) {
    const reason = typeof item === 'string'
      ? item
      : item && typeof item === 'object' && typeof (item as { reason?: unknown }).reason === 'string'
        ? (item as { reason: string }).reason
        : '';
    const clean = scrubDoctorText(reason).replace(/\s+/g, ' ').trim();
    if (clean) { reasons.push(clean.slice(0, 200)); }
  }
  return reasons;
}

/**
 * A warning that the server did not connect (Claude's CONNECT_TIMEOUT is one).
 * A settings hint that merely names MCP_TIMEOUT is not a failed connection.
 * A start that already connected ("latest start connected") is not either.
 */
function isConnectFailure(reason: string): boolean {
  if (/latest start connected/i.test(reason)) { return false; }
  // "timed out" needs a space, so a settings sentence ("the timeout is 30s",
  // "sets MCP_TIMEOUT") is not a failed connection. CONNECT_TIMEOUT still is.
  return /CONNECT_TIMEOUT|ETIMEDOUT|timed?\s+out|econnrefused|econnreset|enotfound|could not connect|cannot connect|failed to connect|connection\s+timeout|connection (?:failed|refused|reset)/i.test(reason);
}

/** Claude keeps a timeout that is still inside this window. Match the CLI. */
const CONNECT_RECENT_MS = 3 * 24 * 60 * 60 * 1000;

/** ISO, or epoch milliseconds (the report may pass the stamp as a number). */
function stampMs(iso: string | undefined): number | undefined {
  if (!iso) { return undefined; }
  const parsed = Date.parse(iso);
  if (Number.isFinite(parsed)) { return parsed; }
  if (/^\d{12,16}$/.test(iso)) {
    const ms = Number(iso);
    if (Number.isFinite(ms)) { return ms; }
  }
  return undefined;
}

function isRecentStamp(iso: string | undefined, now: number): boolean {
  // No stamp: a leftover `lastError` must not count as a failure from today.
  if (!iso) { return false; }
  const at = stampMs(iso);
  if (at === undefined) { return false; }
  return now - at <= CONNECT_RECENT_MS;
}

/**
 * `entries[].claude`: the latest start did not connect, and a timeout or
 * failure is recent. A server that connected afterwards does not count.
 */
function connectionNeedsLink(conn: DoctorServerConnection, now: number): boolean {
  if (conn.last === 'connected') { return false; }
  const timeoutRecent = conn.timeouts > 0 && isRecentStamp(conn.lastTimeoutAt, now);
  const failedRecent = (conn.failed || conn.last === 'failed') && isRecentStamp(conn.lastAt ?? conn.lastTimeoutAt, now);
  const timedOut = conn.last === 'timeout' && isRecentStamp(conn.lastTimeoutAt, now);
  return timeoutRecent || failedRecent || timedOut;
}

function flagServer(name: string, flags: { office: boolean; memory: boolean; other: boolean }): void {
  const folded = name.toLowerCase();
  if (!folded) { flags.office = true; flags.memory = true; return; }
  if (folded.includes('pixel-office')) { flags.office = true; }
  else if (folded.includes('synthetic') || folded.includes('synthmem')) { flags.memory = true; }
  else { flags.other = true; }
}

/** Which card a server name, or a warning that quotes that name, belongs to. */
function serverFamily(text: string): 'office' | 'memory' | '' {
  const folded = text.toLowerCase();
  if (folded.includes('pixel-office')) { return 'office'; }
  if (folded.includes('synthetic') || folded.includes('synthmem')) { return 'memory'; }
  return '';
}

/**
 * A top-level warning has no server field; the name is only in the sentence.
 * If every record we have for that server already connected, the warning is
 * the recovered start and the link stays off.
 */
function unnamedConnectStillDown(
  reason: string,
  connections: DoctorServerConnection[],
  now: number,
): 'office' | 'memory' | 'both' | 'none' {
  const family = serverFamily(reason);
  const same = family
    ? connections.filter((c) => serverFamily(c.server) === family)
    : connections;
  if (same.length > 0 && same.every((c) => c.last === 'connected')) { return 'none'; }
  if (family === 'office' || family === 'memory') { return family; }
  if (same.some((c) => connectionNeedsLink(c, now))) { return 'none'; }
  return 'both';
}

/**
 * Which sign-in card should offer "Check MCP setup".
 * An error with no server name is the machine (node, a global autodev) and blocks both.
 * Any other error still shows on the Pixel Office card, the one that is always visible.
 * A connection timeout or failure reported as a warning does too, including
 * Claude's per-server record (`entries[].claude`) when the latest start did not connect.
 */
export function mcpCardFlags(summary: DoctorSummary | null): { office: boolean; memory: boolean } {
  if (!summary?.ok || summary.status === 'ok') { return { office: false, memory: false }; }
  const flags = { office: false, memory: false, other: false };
  const now = summary.checkedAt;
  const connections = summary.connections ?? [];
  const connected = new Set(connections.filter((c) => c.last === 'connected').map((c) => c.server));
  for (const problem of summary.problems) {
    const connectWarn = problem.status === 'warn' && isConnectFailure(problem.reason);
    if (problem.status !== 'error' && !connectWarn) { continue; }
    // The CLI still warns after a later successful start. That server is up.
    if (connectWarn && problem.server && connected.has(problem.server)) { continue; }
    if (connectWarn && !problem.server) {
      const which = unnamedConnectStillDown(problem.reason, connections, now);
      if (which === 'office') { flags.office = true; }
      else if (which === 'memory') { flags.memory = true; }
      else if (which === 'both') { flags.office = true; flags.memory = true; }
      continue;
    }
    flagServer(problem.server ?? '', flags);
  }
  for (const conn of summary.connections ?? []) {
    if (!connectionNeedsLink(conn, now)) { continue; }
    flagServer(conn.server, flags);
  }
  // An error about some other server, or an error with no detail, still shows
  // on the Pixel Office card. A warning that is not a connection failure does not.
  if (!flags.office && !flags.memory && flags.other) { flags.office = true; }
  if (!flags.office && !flags.memory && !flags.other && summary.status === 'error' && summary.problems.length === 0) {
    flags.office = true;
  }
  return { office: flags.office, memory: flags.memory };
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
    return { tone: 'warn', headline: scrubDoctorText(headline), items: [], more: 0, canRepair: false };
  }
  if (summary.status === 'ok' || summary.problems.length === 0) {
    if (o.quiet) { return null; }
    const headline = summary.checked
      ? `The MCP servers here will start (${summary.checked} checked).`
      : 'No AutoDev or npx MCP servers to check here.';
    return { tone: 'ok', headline: scrubDoctorText(headline), items: [], more: 0, canRepair: false };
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
    headline: scrubDoctorText(headline),
    items: summary.problems.slice(0, max),
    more: Math.max(0, summary.problems.length - max),
    canRepair: summary.repairable,
  };
}

/** The Repair prompt is modal, so it cannot sit unresolved in the Notification Center. */
export function repairDialogOptions(): { modal: true } {
  return { modal: true };
}

/**
 * Identity of the repairable findings. The modal is shown once per identity:
 * Check again, and the card link, do not open it a second time for the same
 * break. A different folder or a different finding does.
 */
export function repairPromptKey(workspace: string, summary: DoctorSummary): string | null {
  if (!summary.ok || !summary.repairable) { return null; }
  const parts = summary.problems
    .filter((problem) => problem.repairable)
    .map((problem) => `${problem.server ?? ''}|${problem.reason}|${problem.command ?? ''}`)
    .sort();
  if (!parts.length) { return null; }
  return `${workspace}\n${parts.join('\n')}`;
}

/** Whether this check should open the modal, and the key to remember if it does. */
export function repairPromptDecision(
  previousKey: string,
  workspace: string,
  summary: DoctorSummary,
): { prompt: boolean; key: string } {
  const key = repairPromptKey(workspace, summary) ?? '';
  if (!key) { return { prompt: false, key: '' }; }
  if (key === previousKey) { return { prompt: false, key }; }
  return { prompt: true, key };
}

/**
 * Ask whether to repair. Does not take a busy lock: the panel must keep
 * accepting Check again and Repair while this dialog is open, and re-check
 * `busy` when it closes so a click during the dialog is not started twice.
 */
export async function offerRepair(args: {
  summary: DoctorSummary;
  ask: (headline: string, options: { modal: true }) => Promise<string | undefined>;
  busy: () => boolean;
  sameFolder: () => boolean;
  repair: () => Promise<void>;
}): Promise<void> {
  if (!args.summary.ok || !args.summary.repairable) { return; }
  const headline = scrubDoctorText(doctorView(args.summary, { quiet: false })?.headline ?? 'MCP setup can be repaired.');
  const picked = await args.ask(headline, repairDialogOptions());
  if (picked !== 'Repair' || !args.sameFolder() || args.busy()) { return; }
  await args.repair();
}

/** Webview messages. Repair is ignored unless the report currently says it is repairable. */
export function acceptPanelCommand(command: unknown, summary: DoctorSummary | null): 'repair' | 'recheck' | null {
  if (command === 'recheck') { return 'recheck'; }
  if (command === 'repair' && !!summary?.ok && summary.repairable) { return 'repair'; }
  return null;
}

/** After Repair: what changed, in plain words. */
export function repairedNote(summary: DoctorSummary): string {
  if (!summary.ok) { return scrubDoctorText(`The repair did not finish: ${summary.error}`); }
  const n = summary.repaired ?? 0;
  const skipped = summary.skipped ?? 0;
  const reasons = summary.skippedReasons ?? [];
  const deleted = n
    ? `Deleted ${n} broken ${n === 1 ? 'copy' : 'copies'} of AutoDev from the npx cache. npx downloads a fresh one the next time a server starts.`
    : '';
  const left = skipped
    ? `Left ${skipped} broken ${skipped === 1 ? 'copy' : 'copies'} in place because ${skipped === 1 ? 'it is' : 'they are'} in use.${reasons.length ? ` ${reasons.join(' ')}` : ''}`
    : '';
  const done = [deleted, left].filter(Boolean).join(' ') || 'Nothing needed deleting.';
  // Reload only when a copy was actually removed. A skip, or a no-op, changed nothing.
  if (summary.status === 'error') { return scrubDoctorText(`${done} Something is still wrong.`); }
  if (n > 0) { return scrubDoctorText(`${done} Reload the window, or reconnect the MCP server, to use it.`); }
  return scrubDoctorText(done);
}

/** Split on `backticks` so the panel can set the code span in mono. Odd indexes are code. */
export function codeSpans(text: string): string[] {
  const parts = text.split('`');
  return parts.length % 2 === 1 ? parts : [text];
}

export function formatDoctorText(summary: DoctorSummary, workspace: string): string {
  const view = doctorView(summary, { quiet: false, max: 50 });
  const lines = [`MCP setup — ${workspace}`];
  if (!view) { return scrubDoctorText(lines.join('\n')); }
  lines.push(view.headline);
  for (const problem of view.items) {
    const where = problem.server ? ` (${problem.server})` : '';
    lines.push(`- ${problem.status}${where}: ${problem.reason}`);
    if (problem.fix) { lines.push(`  fix: ${problem.fix}`); }
    if (problem.command && !problem.repairable) { lines.push(`  run: ${problem.command}`); }
  }
  if (view.more > 0) { lines.push(`…and ${view.more} more.`); }
  if (view.canRepair) { lines.push('Repair deletes only idle, incomplete copies of autodev-cli in the npx cache.'); }
  return scrubDoctorText(lines.join('\n'));
}

/** How long a passive answer is reused. An explicit check passes `force`. */
export const DOCTOR_TTL_MS = 30 * 60_000;
/** First wait after a passive check fails. Each further failure doubles it. */
export const MCP_BACKOFF_BASE_MS = 60_000;
/** Cap for that wait. A success starts the sequence over. */
export const MCP_BACKOFF_MAX_MS = 30 * 60_000;
/** `autodev --version` under load took 3.3–6s. 3s started the old CLI anyway. */
export const CLI_VERSION_PROBE_MS = 10_000;

const cache = new Map<string, { at: number; holdMs: number; p: Promise<DoctorSummary> }>();
/** Passive-failure wait for a folder. Cleared on success and on forget. */
const passiveBackoff = new Map<string, number>();
const lastRun = new Map<string, Promise<unknown>>();
/** PATH CLI path → version and whether `mcp doctor` is missing. Keyed with mtime so an upgrade is noticed. */
const pathCliFacts = new Map<string, { mtimeMs: number; version?: string; noDoctor: boolean }>();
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
  passiveBackoff.delete(resolved);
  for (const key of [...cache.keys()]) {
    if (key.slice(2) === resolved) { cache.delete(key); }
  }
}

/** Next passive-failure hold. The first failure waits {@link MCP_BACKOFF_BASE_MS}. */
function noteBackoff(dir: string): number {
  const prev = passiveBackoff.get(dir);
  const delay = prev === undefined ? MCP_BACKOFF_BASE_MS : Math.min(prev * 2, MCP_BACKOFF_MAX_MS);
  passiveBackoff.set(dir, delay);
  return delay;
}

/** Kill every doctor this module started. Called when the extension deactivates. */
export function reapMcpDoctors(): void {
  for (const [, stop] of [...running]) {
    try { stop(); } catch { /* best effort */ }
  }
}

/** Test isolation. Does not belong on the command path. */
export function resetMcpDoctorForTests(): void {
  cache.clear();
  passiveBackoff.clear();
  lastRun.clear();
  behind.clear();
  pathCliFacts.clear();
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

/**
 * Node options so a host that predates default require(esm) can load domutils 4.
 * The flag exists on Node 20.17–20.18 and 22.0–22.11. 20.19+ and 22.12+ already
 * require() an ES module, and an explicit disable is left alone.
 * Returns the existing value when nothing should change.
 */
export function requireEsmLaunchOptions(
  nodeVersion: string,
  requireModule: boolean | undefined,
  nodeOptions: string | undefined,
): string | undefined {
  if (requireModule === true) { return nodeOptions; }
  const match = /^v?(\d+)\.(\d+)/.exec(nodeVersion);
  if (!match) { return nodeOptions; }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const needsFlag = (major === 20 && minor >= 17 && minor < 19) || (major === 22 && minor < 12);
  if (!needsFlag) { return nodeOptions; }
  const current = nodeOptions ?? '';
  if (/--no-experimental-require-module|--no-require-module/.test(current)) { return nodeOptions; }
  if (/(^|\s)--(experimental-require-module|require-module)(\s|$)/.test(current)) { return nodeOptions; }
  const flag = '--experimental-require-module';
  return current ? `${current} ${flag}` : flag;
}

/** Inside VS Code, process.execPath is Electron: without ELECTRON_RUN_AS_NODE it starts VS Code, not node. */
function nodeEnv(cmd: string, deps: DoctorDeps): NodeJS.ProcessEnv {
  const env = cliEnv(deps.env ?? process.env);
  const execPath = deps.execPath ?? process.execPath;
  const electron = deps.electron ?? !!process.versions.electron;
  if (electron && cmd === execPath) { env.ELECTRON_RUN_AS_NODE = '1'; }
  // Only the extension host's own Node runs a script from this install.
  // A PATH `autodev` is a different binary and keeps its own module tree.
  if (cmd === execPath) {
    const features = process.features as { require_module?: boolean };
    const next = requireEsmLaunchOptions(
      deps.nodeVersion ?? process.versions.node,
      deps.requireModule ?? features.require_module,
      env.NODE_OPTIONS,
    );
    if (next !== undefined && next !== env.NODE_OPTIONS) { env.NODE_OPTIONS = next; }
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
 * Find a CLI file: AUTODEV_CLI_JS, then the bundled package on disk, then
 * `autodev` from detectBinPath. A published VSIX has no bundled file, so
 * this can return the PATH binary. resolveDoctorLaunch decides whether that
 * binary is new enough to run: an older PATH CLI loses to the in-process
 * doctor, which is the CLI this extension was built with.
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
    const bundled = path.join(d.extensionPath, 'node_modules', 'autodev-cli', 'bin', 'autodev.js');
    if (d.fileExists(bundled)) { return { cmd: d.execPath, prefix: [bundled], via: 'bundled' }; }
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

function moduleDir(): string | undefined {
  try { return typeof __dirname === 'string' ? __dirname : undefined; } catch { return undefined; }
}

/** The bundled doctor script: the VSIX bundle, else the tsc output beside this file. */
export function bundledDoctorWorker(d: { extensionPath?: string; fileExists: (p: string) => boolean }): string | null {
  const candidates: string[] = [];
  if (d.extensionPath) {
    candidates.push(
      path.join(d.extensionPath, 'out', 'mcpDoctorWorker.bundle.js'),
      path.join(d.extensionPath, 'out', 'mcpDoctorWorker.js'),
    );
  }
  const here = moduleDir();
  if (here) {
    candidates.push(
      path.join(here, 'mcpDoctorWorker.bundle.js'),
      path.join(here, 'mcpDoctorWorker.js'),
    );
  }
  for (const file of candidates) {
    if (d.fileExists(file)) { return file; }
  }
  return null;
}

/**
 * Run the bundled library in a child. The extension host only waits.
 * Tests pass `workerPath` (or `inProcess`) so they do not need the bundle.
 */
function spawnBundledDoctor(
  dir: string,
  opts: { full: boolean; repair: boolean },
  deps: DoctorDeps,
  onChild: (stop: () => void) => void,
): Promise<unknown> {
  const exists = deps.fileExists ?? ((p: string) => { try { return fs.existsSync(p); } catch { return false; } });
  const script = deps.workerPath ?? bundledDoctorWorker({
    ...(deps.extensionPath ? { extensionPath: deps.extensionPath } : {}),
    fileExists: exists,
  });
  if (!script) { return Promise.resolve({ error: 'The bundled MCP check is not in this install.' }); }
  const payload = JSON.stringify({ dir, full: opts.full, repair: opts.repair });
  return new Promise((resolve) => {
    let settled = false;
    let stdout = '';
    let stderr = '';
    const finish = (report: unknown): void => {
      if (settled) { return; }
      settled = true;
      resolve(report);
    };
    let child: ChildProcess;
    try {
      child = spawn(deps.execPath ?? process.execPath, [script, payload], {
        cwd: dir,
        env: nodeEnv(deps.execPath ?? process.execPath, deps),
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      finish({ error: scrubDoctorText(message).slice(0, 300) || 'The MCP check failed.' });
      return;
    }
    const stop = (): void => {
      try { (deps.killTree ?? defaultKillTree)(child.pid); } catch { /* best effort */ }
    };
    running.set(child, stop);
    onChild(stop);
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      if (stdout.length < 8 * 1024 * 1024) { stdout += chunk; }
      if (settled) { return; }
      // One complete JSON report, and the child has not exited (a probe pipe
      // can keep it alive). Take the report and stop the child. Mixed stdout
      // (a log line, then the object) does not parse as a whole and waits for
      // close, where parseDoctorStdout keeps the last object.
      const parsed = completeDoctorStdout(stdout);
      if (parsed === undefined) { return; }
      running.delete(child);
      finish(parsed);
      try { stop(); } catch { /* best effort */ }
    });
    child.stderr?.on('data', (chunk: string) => {
      if (stderr.length < 64 * 1024) { stderr += chunk; }
    });
    child.on('error', (err) => {
      running.delete(child);
      finish({ error: scrubDoctorText(err.message).slice(0, 300) || 'The MCP check failed.' });
    });
    child.on('close', () => {
      running.delete(child);
      const parsed = parseDoctorStdout(stdout);
      if (parsed !== undefined) { finish(parsed); return; }
      const line = scrubDoctorText(stderr).trim().split('\n').filter(Boolean).pop();
      finish({ error: (line || 'The MCP check gave no answer.').slice(0, 300) });
    });
  });
}

function failureText(err: unknown, stderr: string, stdout: string): string {
  const text = scrubDoctorText(`${stderr}\n${stdout}`).trim();
  const line = text.split('\n').map((s) => s.trim()).filter(Boolean).pop();
  if (line) { return line.slice(0, 300); }
  return err ? 'The MCP check failed.' : 'The MCP check gave no answer.';
}

function isUnavailable(stderr: string, stdout: string): boolean {
  // Older than 1.4.140: `error: unknown option '--json'`. A CLI with `mcp` but
  // no doctor: `unknown command 'doctor'`. Either way this binary cannot check.
  return /unknown command|unknown option|too many arguments/i.test(`${stderr}\n${stdout}`);
}

function couldNotRequireEsm(stderr: string, stdout: string): boolean {
  // domutils 4 is ESM-only. A host Node without require(esm) exits here
  // before printing a doctor report. The bundled check can still answer.
  return /ERR_REQUIRE_ESM/.test(`${stderr}\n${stdout}`);
}

/** Stdout that is exactly one doctor JSON object (still streaming otherwise). */
function completeDoctorStdout(out: string): unknown | undefined {
  const trimmed = out.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) { return undefined; }
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) { return undefined; }
    const record = parsed as Record<string, unknown>;
    if (typeof record.status === 'string' || typeof record.error === 'string' || Array.isArray(record.entries)) {
      return parsed;
    }
  } catch { /* a partial chunk */ }
  return undefined;
}

/**
 * The doctor prints one JSON object. npm (and others) may write a line with
 * a `{` before that object. Prefer a whole JSON line from the end, then a
 * pretty-printed object that starts on its own line. Never the first `{`.
 */
function parseDoctorStdout(out: string): unknown | undefined {
  const trimmed = out.trim();
  if (!trimmed) { return undefined; }
  try { return JSON.parse(trimmed) as unknown; } catch { /* a line before the JSON */ }
  const lines = trimmed.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line.startsWith('{') || !line.endsWith('}')) { continue; }
    try { return JSON.parse(line) as unknown; } catch { /* not this line */ }
  }
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].trim().startsWith('{')) { continue; }
    try { return JSON.parse(lines.slice(i).join('\n')) as unknown; } catch { /* keep looking */ }
  }
  return undefined;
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
        env: nodeEnv(resolved.cmd, deps),
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true,
      }, (err, stdout, stderr) => {
        const out = String(stdout ?? '');
        const errText = String(stderr ?? '');
        const parsed = parseDoctorStdout(out);
        if (parsed !== undefined) {
          finish(summarizeDoctorReport(parsed, now));
          return;
        }
        if (isUnavailable(errText, out)) {
          finish({ ok: false, unavailable: true, error: 'This AutoDev CLI has no MCP check yet (it needs a newer CLI).' });
          return;
        }
        if (couldNotRequireEsm(errText, out)) {
          finish({ ok: false, unavailable: true, error: 'This AutoDev CLI could not be started.' });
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

/** `mcp doctor` shipped in autodev-cli 1.10.21. 1.4.140 added `mcp` but not the doctor. */
export const MCP_DOCTOR_MIN_VERSION = '1.10.21';

function versionAtLeast(version: string, min: string): boolean {
  const parse = (v: string): number[] => v.split('.').map((part) => Number.parseInt(part, 10) || 0);
  const a = parse(version);
  const b = parse(min);
  for (let i = 0; i < 3; i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) { return diff > 0; }
  }
  return true;
}

function parseCliVersion(text: string): string | undefined {
  return text.match(/\b(\d+\.\d+\.\d+)\b/)?.[1];
}

function defaultMtime(file: string): number {
  try { return fs.statSync(file).mtimeMs; } catch { return 0; }
}

function execText(cmd: string, args: string[], deps: DoctorDeps, timeoutMs: number): Promise<{ stdout: string; stderr: string }> {
  const exec = deps.execFile ?? nodeExecFile;
  const killTree = deps.killTree ?? defaultKillTree;
  return new Promise((resolve) => {
    let settled = false;
    let child: ChildProcess | undefined;
    const finish = (stdout: string, stderr: string): void => {
      if (settled) { return; }
      settled = true;
      clearTimeout(timer);
      resolve({ stdout, stderr });
    };
    const timer = setTimeout(() => {
      try { killTree(child?.pid); } catch { /* best effort */ }
      finish('', '');
    }, timeoutMs);
    try {
      child = exec(cmd, args, {
        env: cliEnv(deps.env ?? process.env),
        maxBuffer: 1024 * 1024,
        windowsHide: true,
      }, (_err, stdout, stderr) => {
        finish(String(stdout ?? ''), String(stderr ?? ''));
      });
    } catch {
      finish('', '');
    }
  });
}

async function probeCliVersion(cmd: string, deps: DoctorDeps): Promise<string | undefined> {
  const { stdout, stderr } = await execText(cmd, ['--version'], deps, deps.versionProbeMs ?? CLI_VERSION_PROBE_MS);
  return parseCliVersion(`${stdout}\n${stderr}`);
}

/**
 * A PATH CLI is spawned only when it is new enough, and not again after it
 * has already answered that it has no doctor. The cache is per path and
 * version (mtime stands in for the binary, so a replaced CLI is re-read).
 */
async function pathCliCanDoctor(cmd: string, deps: DoctorDeps): Promise<boolean> {
  const mtimeMs = deps.statMtime ? deps.statMtime(cmd) : defaultMtime(cmd);
  const hit = pathCliFacts.get(cmd);
  if (hit && hit.mtimeMs === mtimeMs) {
    if (hit.noDoctor) { return false; }
    return hit.version === undefined || versionAtLeast(hit.version, MCP_DOCTOR_MIN_VERSION);
  }
  const version = await probeCliVersion(cmd, deps);
  const tooOld = version !== undefined && !versionAtLeast(version, MCP_DOCTOR_MIN_VERSION);
  pathCliFacts.set(cmd, { mtimeMs, ...(version ? { version } : {}), noDoctor: tooOld });
  return !tooOld;
}

function markPathCliNoDoctor(cmd: string): void {
  const hit = pathCliFacts.get(cmd);
  if (hit) { hit.noDoctor = true; return; }
  pathCliFacts.set(cmd, { mtimeMs: 0, noDoctor: true });
}

/**
 * CLI to spawn, or null to use the in-process doctor.
 * In a published VSIX (no bundled file on disk) the in-process doctor is
 * preferred unless the PATH CLI is new enough (1.10.21+) and has not already
 * said it has no `mcp doctor`. An older PATH CLI is not spawned.
 */
async function resolveDoctorLaunch(deps: DoctorDeps, found: ResolvedCli | null): Promise<ResolvedCli | null> {
  if (!found || !spawnable(found.cmd)) { return null; }
  if (found.via === 'path' && !await pathCliCanDoctor(found.cmd, deps)) { return null; }
  return found;
}

async function runOnce(dir: string, opts: DoctorRunOptions, deps: DoctorDeps, now: number): Promise<DoctorSummary> {
  const deep = !!(opts.full || opts.repair);
  const limit = deps.timeoutMs ?? (deep ? 180_000 : 90_000);
  const found = (deps.resolve ?? (() => defaultResolve(deps)))();
  const resolved = await resolveDoctorLaunch(deps, found);
  let spawned: DoctorSummary | undefined;
  if (resolved) {
    spawned = await spawnDoctor(resolved, dir, { full: !!opts.full, repair: !!opts.repair }, deps, now, limit);
    if (!spawned.ok && spawned.unavailable && resolved.via === 'path') { markPathCliNoDoctor(resolved.cmd); }
    if (spawned.ok || !spawned.unavailable) { return spawned; }
  }
  if (deps.inProcessFallback === false) {
    const skippedOldPath = !!found && found.via === 'path' && spawnable(found.cmd) && !resolved;
    return spawned ?? {
      ok: false,
      unavailable: true,
      error: skippedOldPath
        ? 'This AutoDev CLI has no MCP check yet (it needs a newer CLI).'
        : 'The AutoDev CLI was not found.',
      checkedAt: now,
    };
  }
  let stopChild: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<DoctorSummary>((resolve) => {
    timer = setTimeout(() => {
      try { stopChild?.(); } catch { /* best effort */ }
      resolve({ ok: false, error: 'The MCP check took too long and was stopped.', checkedAt: now });
    }, limit);
  });
  // The UI may stop waiting. A repair's child is killed with the timeout; an
  // injected in-process stand-in (tests) keeps going, and the next check waits.
  const work = (async (): Promise<DoctorSummary> => {
    try {
      const report = deps.inProcess
        ? await deps.inProcess(dir, { full: !!opts.full, repair: !!opts.repair })
        : await spawnBundledDoctor(dir, { full: !!opts.full, repair: !!opts.repair }, deps, (stop) => { stopChild = stop; });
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
 * `force`, a repair, or DOCTOR_TTL_MS. A passive failure is kept only for the
 * backoff (a minute, then two, capped at {@link MCP_BACKOFF_MAX_MS}) and that
 * wait resets after a successful check.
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
  if (!opts.repair && !opts.force && hit && now() - hit.at < hit.holdMs) { return hit.p; }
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
  cache.set(key, { at: now(), holdMs: DOCTOR_TTL_MS, p });
  void p.then((summary) => {
    const entry = cache.get(key);
    const passive = !opts.full && !opts.repair && !opts.force;
    if (summary.ok) {
      passiveBackoff.delete(resolvedDir);
    } else if (!summary.unavailable && entry?.p === p) {
      if (passive) {
        entry.at = now();
        entry.holdMs = noteBackoff(resolvedDir);
      } else {
        cache.delete(key);
      }
    }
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
