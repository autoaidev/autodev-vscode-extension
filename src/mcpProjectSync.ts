// Editor-facing MCP sync for a folder the AutoDev app manages.
//
// The CLI treats that folder as attached: every .mcp.json writer throws, and
// syncProjectMcpServers only updates the loop's per-process files under
// .autodev/. An MCP-only session never starts that loop. The editor reads
// <root>/.mcp.json (and the provider copies the normal sync writes), so Save
// All & Sync has to write those files itself, next to the office entry the
// app already put there.
//
// Built-in checkboxes live in settings `disabledBuiltinMcp`, not in the Save
// payload. This module is what copies the ticked ones into the project files.

import * as fs from 'fs';
import * as path from 'path';
import { ConfigManager } from 'autodev-cli/configManager';
import { isAttachedRoot, isOfficeMcpName } from 'autodev-cli/core/attachedFolder';
import { readJsonConfig, updateJsonConfig, type JsonObject } from 'autodev-cli/core/jsoncFile';
import { ensureGitExclude, gitTrackedUnder } from 'autodev-cli/core/projectGitignore';
import { resolveMcpStartupTimeoutSec } from 'autodev-cli/core/mcpStartupTimeout';
import { tomlBasicString } from 'autodev-cli/core/officeBridge';
import {
  DISABLED_MCP_FILE,
  entryIsOff,
  isRemoteMcp,
  loadProjectDisabledMcp,
  projectMcpUnparseable,
  removeProjectUserMcp,
  saveProjectUserMcp,
  type McpJsonEntries,
  type McpJsonEntry,
} from 'autodev-cli/core/projectMcp';
import { writeFileSecure } from 'autodev-cli/core/secureFile';
import { loadSettingsForRoot } from 'autodev-cli/core/settingsLoader';
import { DEFAULT_MCP_SERVERS } from 'autodev-cli/mcpManager';

const BUILTIN_NAMES = new Set(DEFAULT_MCP_SERVERS.map((s) => s.name));
// Names this editor last wrote into the provider files. A server removed from
// .mcp.json is no longer in that file or the disabled side store, so the next
// sync would otherwise leave it in .vscode/mcp.json and opencode.json.
const EDITOR_MANAGED_NAMES = path.join('.autodev', 'mcp-managed-names.json');
// Keys of an entry the Tools form rebuilds. Anything else on a server the user
// wrote by hand (cwd, timeout, ...) is carried over on save.
const FORM_KEYS = new Set(['command', 'args', 'env', 'type', 'url', 'headers', 'enabled', 'alwaysLoad', '_meta']);

/**
 * An app-managed folder is the user's own repo, and its .autodev/ is the only
 * path AutoDev git-excludes there. These files can hold MCP keys (env, bearer
 * headers), so a tracked one is not written, and an untracked one is added to
 * .git/info/exclude before it is.
 */
function guardEditorFile(root: string, rel: string): void {
  const tracked = gitTrackedUnder(root, rel);
  if (tracked && tracked.length > 0) {
    throw new Error(`${rel} is tracked by git, so MCP servers were not written to it`);
  }
  ensureGitExclude(root, [rel]);
}

/** Claude Code on Windows starts `npx` only through `cmd /c` (the form the app writes for the office entry). */
function launcherFor(command: string, args: string[], platform: NodeJS.Platform): { command: string; args: string[] } {
  return platform === 'win32' && command === 'npx'
    ? { command: 'cmd', args: ['/c', 'npx', ...args] }
    : { command, args: [...args] };
}

function carryHandWrittenKeys(prev: McpJsonEntry | undefined, next: McpJsonEntry): McpJsonEntry {
  if (!prev || isRemoteMcp(prev) !== isRemoteMcp(next)) { return next; }
  const extras: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(prev)) {
    if (!FORM_KEYS.has(k)) { extras[k] = v; }
  }
  if (!isRemoteMcp(next) && prev.type === 'stdio') { extras['type'] = 'stdio'; }
  return { ...(extras as McpJsonEntry), ...next };
}

export function mcpSavedNotice(count: number): string {
  const label = count === 1 ? '1 MCP server' : `${count} MCP servers`;
  return `${label} saved to .mcp.json.`;
}

/** Full replace of user entries. On an app-managed folder this does not throw. */
export function saveUserMcp(root: string, userEntries: McpJsonEntries): void {
  if (!isAttachedRoot(root)) {
    saveProjectUserMcp(root, userEntries);
    return;
  }
  const current = readProjectServers(root);
  const next: McpJsonEntries = {};
  for (const [name, entry] of Object.entries(current)) {
    if (isOfficeMcpName(name) || isBuiltinRow(name, entry)) { next[name] = entry; }
  }
  const disabled: McpJsonEntries = {};
  for (const [name, raw] of Object.entries(userEntries)) {
    if (!raw || isOfficeMcpName(name) || BUILTIN_NAMES.has(name)) { continue; }
    if (!isRemoteMcp(raw) && typeof raw.command !== 'string') { continue; }
    if (entryIsOff(raw)) {
      disabled[name] = stampUser(name, raw, false);
      delete next[name];
    } else {
      next[name] = carryHandWrittenKeys(current[name], stampUser(name, raw, true));
    }
  }
  for (const name of Object.keys(current)) {
    if (isOfficeMcpName(name) || isBuiltinRow(name, current[name])) { continue; }
    if (!Object.prototype.hasOwnProperty.call(userEntries, name)) { delete next[name]; }
  }
  writeProjectServers(root, next);
  writeDisabledStore(root, disabled);
}

/**
 * Remove one user server. The app's office entry and the built-in names stay:
 * those are turned off with the Tools checkboxes, not deleted here.
 * Returns false when nothing was removed.
 */
export function removeUserMcp(root: string, name: string): boolean {
  if (!name || isOfficeMcpName(name) || BUILTIN_NAMES.has(name)) { return false; }
  if (!isAttachedRoot(root)) { return removeProjectUserMcp(root, name); }
  const current = readProjectServers(root);
  const disabled = { ...loadProjectDisabledMcp(root) };
  const had = Object.prototype.hasOwnProperty.call(current, name) || Object.prototype.hasOwnProperty.call(disabled, name);
  if (!had) { return false; }
  if (Object.prototype.hasOwnProperty.call(current, name)) {
    const next = { ...current };
    delete next[name];
    writeProjectServers(root, next);
  }
  if (Object.prototype.hasOwnProperty.call(disabled, name)) {
    delete disabled[name];
    writeDisabledStore(root, disabled);
  }
  return true;
}

/**
 * Sync provider MCP files for this folder.
 * A normal folder uses the CLI sync, which already writes .mcp.json.
 * An app-managed folder writes the editor files the CLI skips, then refreshes
 * the loop's .autodev copies. Returns the server names now in .mcp.json.
 */
export function syncWorkspaceMcp(root: string, platform: NodeJS.Platform = process.platform): string[] {
  if (!isAttachedRoot(root)) {
    ConfigManager.syncProjectMcpServers(root);
    return projectServerNames(root);
  }
  const { servers, managedNames } = materializeAttachedProjectMcp(root, platform);
  // The loop's own copies under .autodev/ (claude-mcp.json, copilot-mcp.json,
  // opencode/) stay the CLI's: they carry office-pushed servers and the loop's
  // single `pixel-office` connection, which the editor set does not.
  try { ConfigManager.syncProjectMcpServers(root); }
  catch { /* the loop copies are secondary; the project files below are the editor's */ }
  fanOutEditorMcp(root, servers, managedNames);
  writeEditorManagedNames(root, [
    ...Object.keys(servers),
    ...Object.keys(loadProjectDisabledMcp(root)),
  ]);
  return Object.keys(servers);
}

function materializeAttachedProjectMcp(root: string, platform: NodeJS.Platform): { servers: McpJsonEntries; managedNames: Set<string> } {
  const before = readProjectServers(root);
  const disabledBuiltins = disabledBuiltinNames(root);
  const servers: McpJsonEntries = {};
  for (const [name, entry] of Object.entries(before)) {
    if (isOfficeMcpName(name)) { servers[name] = cloneEntry(entry); }
  }
  for (const spec of DEFAULT_MCP_SERVERS) {
    if (disabledBuiltins.has(spec.name) || isOfficeMcpName(spec.name) || servers[spec.name]) { continue; }
    servers[spec.name] = {
      ...launcherFor(spec.command, spec.args, platform),
      ...(spec.env ? { env: { ...spec.env } } : {}),
      alwaysLoad: true,
      _meta: { managedBy: 'autoaidev', name: spec.name, kind: 'builtin' },
    };
  }
  const parked: McpJsonEntries = {};
  for (const [name, entry] of Object.entries(before)) {
    if (isOfficeMcpName(name) || BUILTIN_NAMES.has(name)) { continue; }
    if (entryIsOff(entry)) { parked[name] = entry; continue; }
    servers[name] = cloneEntry(entry);
  }
  if (Object.keys(parked).length > 0) {
    const disabled = { ...loadProjectDisabledMcp(root) };
    for (const [name, entry] of Object.entries(parked)) {
      if (!disabled[name]) { disabled[name] = { ...cloneEntry(entry), enabled: false }; }
    }
    writeDisabledStore(root, disabled);
  }
  writeProjectServers(root, servers);
  const managedNames = new Set<string>([
    ...readEditorManagedNames(root),
    ...Object.keys(before),
    ...Object.keys(servers),
    ...BUILTIN_NAMES,
    ...Object.keys(loadProjectDisabledMcp(root)),
    'pixel-office',
  ]);
  return { servers, managedNames };
}

function fanOutEditorMcp(root: string, servers: McpJsonEntries, managedNames: Set<string>): void {
  const timeoutSec = startupTimeoutSec(root);
  const timeoutMs = timeoutSec * 1000;
  const failures: string[] = [];
  const step = (label: string, fn: () => void) => {
    try { fn(); }
    catch (err) { failures.push(`${label}: ${err instanceof Error ? err.message : String(err)}`); }
  };
  step('.vscode/mcp.json', () => {
    guardEditorFile(root, '.vscode/mcp.json');
    updateJsonConfig(path.join(root, '.vscode', 'mcp.json'), (cfg) => {
      const srv = asObject(cfg['servers']);
      for (const name of managedNames) {
        const entry = servers[name];
        if (!entry) { delete srv[name]; continue; }
        srv[name] = vscodeServer(entry);
      }
      cfg['servers'] = srv;
    }, { secure: true, warnRoot: root });
  });
  step('opencode.json', () => {
    guardEditorFile(root, 'opencode.json');
    updateJsonConfig(path.join(root, 'opencode.json'), (cfg) => {
      const mcp = asObject(cfg['mcp']);
      for (const name of managedNames) {
        const entry = servers[name];
        if (!entry) { delete mcp[name]; continue; }
        mcp[name] = opencodeServer(entry, timeoutMs);
      }
      cfg['mcp'] = mcp;
      const exp = asObject(cfg['experimental']);
      exp['mcp_timeout'] = timeoutMs;
      cfg['experimental'] = exp;
    }, { secure: true, warnRoot: root });
  });
  step('.grok/config.toml', () => {
    guardEditorFile(root, '.grok/config.toml');
    writeGrokMcp(path.join(root, '.grok', 'config.toml'), servers, managedNames, timeoutSec);
  });
  if (failures.length > 0) {
    throw new Error(`MCP servers are in .mcp.json, but ${failures.join('; ')}`);
  }
}

function vscodeServer(entry: McpJsonEntry): JsonObject {
  if (isRemoteMcp(entry) && entry.url) {
    return {
      type: entry.type === 'sse' ? 'sse' : 'http',
      url: entry.url,
      ...(entry.headers ? { headers: { ...entry.headers } } : {}),
    };
  }
  return {
    command: entry.command,
    args: entry.args ?? [],
    ...(entry.env ? { env: { ...entry.env } } : {}),
  };
}

function opencodeServer(entry: McpJsonEntry, timeoutMs: number): JsonObject {
  if (isRemoteMcp(entry) && entry.url) {
    return {
      type: 'remote',
      url: entry.url,
      enabled: true,
      timeout: timeoutMs,
      ...(entry.headers ? { headers: { ...entry.headers } } : {}),
    };
  }
  const row: JsonObject = {
    type: 'local',
    command: [entry.command, ...(entry.args ?? [])],
    enabled: true,
    timeout: timeoutMs,
  };
  if (entry.env && Object.keys(entry.env).length > 0) { row['environment'] = { ...entry.env }; }
  return row;
}

function writeGrokMcp(filePath: string, servers: McpJsonEntries, managedNames: Set<string>, startupTimeoutSec: number): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  let preserved = '';
  if (fs.existsSync(filePath)) {
    const kept: string[] = [];
    let skipping = false;
    for (const line of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
      const header = /^\s*\[\s*([^\]]*?)\s*\]/.exec(line);
      if (header) {
        // Replace only servers this sync owns. A Grok server the user added
        // themselves stays; the CLI's non-attached writer drops every
        // mcp_servers table, but an app-managed folder was never rewritten
        // before, so a blanket drop would erase servers Save did not enable.
        const server = mcpServerFromTomlHeader(header[1]);
        skipping = server != null && managedNames.has(server);
      }
      if (!skipping) { kept.push(line); }
    }
    preserved = kept.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  }
  const blocks: string[] = [];
  for (const name of managedNames) {
    const entry = servers[name];
    if (!entry) { continue; }
    const key = `mcp_servers.${tomlKey(name)}`;
    if (isRemoteMcp(entry) && entry.url) {
      const lines = [
        `[${key}]`,
        `url = ${tomlBasicString(entry.url)}`,
        'enabled = true',
        `startup_timeout_sec = ${startupTimeoutSec}`,
      ];
      if (entry.headers && Object.keys(entry.headers).length > 0) {
        lines.push('', `[${key}.headers]`);
        for (const [hk, hv] of Object.entries(entry.headers)) {
          lines.push(`${tomlKey(hk)} = ${tomlBasicString(String(hv))}`);
        }
      }
      blocks.push(lines.join('\n'));
    } else if (typeof entry.command === 'string') {
      const lines = [
        `[${key}]`,
        `command = ${tomlBasicString(entry.command)}`,
        `args = [${(entry.args ?? []).map((a) => tomlBasicString(String(a))).join(', ')}]`,
        'enabled = true',
        `startup_timeout_sec = ${startupTimeoutSec}`,
      ];
      if (entry.env && Object.keys(entry.env).length > 0) {
        lines.push('', `[${key}.env]`);
        for (const [ek, ev] of Object.entries(entry.env)) {
          lines.push(`${tomlKey(ek)} = ${tomlBasicString(String(ev))}`);
        }
      }
      blocks.push(lines.join('\n'));
    }
  }
  const out = [preserved, blocks.join('\n\n')].filter(Boolean).join('\n\n').trim() + '\n';
  writeFileSecure(filePath, out);
}

/** Server name from `[mcp_servers.NAME]`, `[mcp_servers.NAME.headers]`, or a quoted name. */
function mcpServerFromTomlHeader(inner: string): string | null {
  const trimmed = inner.trim();
  if (!trimmed.startsWith('mcp_servers')) { return null; }
  let rest = trimmed.slice('mcp_servers'.length);
  if (!rest.startsWith('.')) { return null; }
  rest = rest.slice(1);
  if (rest.startsWith('"') || rest.startsWith("'")) {
    const quote = rest[0];
    let name = '';
    for (let i = 1; i < rest.length; i++) {
      const ch = rest[i];
      if (ch === '\\' && i + 1 < rest.length) { name += rest[i + 1]; i++; continue; }
      if (ch === quote) { return name; }
      name += ch;
    }
    return name;
  }
  const dot = rest.indexOf('.');
  const name = (dot === -1 ? rest : rest.slice(0, dot)).trim();
  return name.length > 0 ? name : null;
}

function tomlKey(name: string): string {
  return /^[A-Za-z0-9_-]+$/.test(name) ? name : tomlBasicString(name);
}

function stampUser(name: string, raw: McpJsonEntry, enabled: boolean): McpJsonEntry {
  const meta = { ...(raw._meta || {}), managedBy: 'autoaidev', name, kind: 'user' as const };
  const shaped = shapeTransport(raw);
  return { ...shaped, alwaysLoad: true, ...(enabled ? {} : { enabled: false }), _meta: meta };
}

function shapeTransport(raw: McpJsonEntry): McpJsonEntry {
  if (isRemoteMcp(raw) && raw.url) {
    return {
      type: raw.type === 'sse' ? 'sse' : 'http',
      url: raw.url,
      ...(raw.headers && typeof raw.headers === 'object' ? { headers: { ...raw.headers } } : {}),
    };
  }
  return {
    command: raw.command,
    args: Array.isArray(raw.args) ? [...raw.args] : [],
    ...(raw.env && typeof raw.env === 'object' ? { env: { ...raw.env } } : {}),
  };
}

function isBuiltinRow(name: string, entry: McpJsonEntry | undefined): boolean {
  return BUILTIN_NAMES.has(name) || entry?._meta?.kind === 'builtin';
}

function disabledBuiltinNames(root: string): Set<string> {
  try {
    const settings = loadSettingsForRoot(root) as { disabledBuiltinMcp?: unknown };
    const list = settings.disabledBuiltinMcp;
    if (!Array.isArray(list)) { return new Set(); }
    return new Set(list.filter((name): name is string => typeof name === 'string'));
  } catch {
    return new Set();
  }
}

function startupTimeoutSec(root: string): number {
  try {
    const settings = loadSettingsForRoot(root) as { mcpStartupTimeoutSec?: number };
    return resolveMcpStartupTimeoutSec(settings);
  } catch {
    return resolveMcpStartupTimeoutSec();
  }
}

function readProjectServers(root: string): McpJsonEntries {
  const file = path.join(root, '.mcp.json');
  const read = readJsonConfig(file);
  if (!read.ok) {
    throw new Error(`.mcp.json could not be read (${read.error}). It was left unchanged.`);
  }
  if (!read.exists) { return {}; }
  // A commented file would lose those comments if rewritten. Leave it alone.
  if (!read.plainJson) {
    throw new Error('.mcp.json has comments and was left unchanged.');
  }
  const servers = read.value['mcpServers'];
  if (servers == null) { return {}; }
  if (typeof servers !== 'object' || Array.isArray(servers)) {
    throw new Error('.mcp.json has no mcpServers object. It was left unchanged.');
  }
  const out: McpJsonEntries = {};
  for (const [name, raw] of Object.entries(servers as Record<string, unknown>)) {
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) { out[name] = raw as McpJsonEntry; }
  }
  return out;
}

function writeProjectServers(root: string, servers: McpJsonEntries): void {
  const why = projectMcpUnparseable(root);
  if (why) {
    throw new Error(`.mcp.json could not be read (${why}). It was left unchanged.`);
  }
  const file = path.join(root, '.mcp.json');
  const read = readJsonConfig(file);
  // Nothing to change: leave the file (and a tracked one) alone.
  if (read.ok && read.exists && read.plainJson
    && JSON.stringify(read.value['mcpServers'] ?? {}) === JSON.stringify(servers)) { return; }
  guardEditorFile(root, '.mcp.json');
  updateJsonConfig(file, (cfg) => {
    cfg.mcpServers = servers as unknown as JsonObject;
  }, { secure: true, warnRoot: root });
}

function writeDisabledStore(root: string, disabled: McpJsonEntries): void {
  const file = path.join(root, DISABLED_MCP_FILE);
  if (Object.keys(disabled).length === 0) {
    try { fs.rmSync(file, { force: true }); } catch { /* already gone */ }
    return;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeFileSecure(file, JSON.stringify({ mcpServers: disabled }, null, 2) + '\n');
}

function readEditorManagedNames(root: string): string[] {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(root, EDITOR_MANAGED_NAMES), 'utf8')) as unknown;
    const arr = Array.isArray(raw) ? raw : null;
    if (!arr) { return []; }
    return arr.filter((name): name is string => typeof name === 'string' && name.length > 0);
  } catch {
    return [];
  }
}

function writeEditorManagedNames(root: string, names: string[]): void {
  const file = path.join(root, EDITOR_MANAGED_NAMES);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const unique = [...new Set(names)].sort();
  writeFileSecure(file, JSON.stringify(unique, null, 2) + '\n');
}

function projectServerNames(root: string): string[] {
  try { return Object.keys(readProjectServers(root)); }
  catch { return []; }
}

function cloneEntry(entry: McpJsonEntry): McpJsonEntry {
  return JSON.parse(JSON.stringify(entry)) as McpJsonEntry;
}

function asObject(value: unknown): JsonObject {
  return value && typeof value === 'object' && !Array.isArray(value) ? { ...(value as JsonObject) } : {};
}
