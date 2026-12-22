// ---------------------------------------------------------------------------
// connectionState — is this folder connected to a Pixel Office (and to
// SyntheticMem), to which one, and is it live right now?
//
// resolveOfficeConnection() is the single answer the sidebar shows. It reads
// every place a binding can come from:
//
//   1. `.autodev/settings.json` (wsUrl, or serverBaseUrl + serverApiKey +
//      webhookSlug), written by `autodev connect`, a pasted invite, the CLI,
//      `autodev office`, or the AutoDev app;
//   2. the OAuth-minted secret for this workspace root in SecretStorage, with
//      the office slug in this workspace's workspaceState;
//   3. an attached folder (`attachedFolder: true`, or listed in
//      ~/.autodev/character-folders.json), or an office character folder
//      (`<office dir>/<character>`, the office dir marked `.autodev-office` or
//      under ~/.autodev/offices or ~/.autodev-app/offices);
//   4. the live connection: this window's task loop (its WebSocket log lines)
//      or another process's `.autodev/ws-presence.lock`.
//
// Conflicts resolve the way the loop connects. Before an in-editor Start,
// injectOfficeTokenFromSecret writes the OAuth secret over settings.json when
// the secret's slug matches this workspace, so that secret wins. In an
// attached folder the editor never starts the loop; the AutoDev app's
// `autodev start` reads settings.json, so settings.json wins there.
//
// Tokens never leave this module except as maskToken() hints.
//
// No vscode import: the gatherers take the same minimal context the OAuth
// helpers take, so `node --test` covers all of it.
// ---------------------------------------------------------------------------

import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { isAttachedRoot } from 'autodev-cli/core/attachedFolder';
import { characterFoldersPath, readCharacterFolders } from 'autodev-cli/core/characterFolders';
import { remoteCatalogEntry } from 'autodev-cli/core/mcpCatalog';
import { OFFICE_MARKER } from 'autodev-cli/core/officeRoot';
import { loadProjectUserMcp } from 'autodev-cli/core/projectMcp';
import { loadSettingsForRoot, parseWsUrl } from 'autodev-cli/core/settingsLoader';
import { readPresenceLock } from 'autodev-cli/presenceGuard';
import {
  memorySecretKey,
  officeSecretKey,
  OFFICE_SLUG_STATE_KEY,
  parseStoredMemoryToken,
  parseStoredOfficeToken,
  PIXEL_OFFICE_ISSUER,
  safeDisplayLabel,
  type StoredMemoryToken,
  type StoredOfficeToken,
} from './oauthClient';
import type { OAuthWorkspaceContext } from './oauthWorkspace';

// ── Shared ──────────────────────────────────────────────────────────────────

export type LiveStatus = 'online' | 'connecting' | 'offline' | 'unknown';

/** What this window's loop said about its WebSocket, from its log lines. */
export type WsSignal = 'connecting' | 'online' | 'removed';

export type LoopStateLike = 'idle' | 'running' | 'stopping' | 'paused';

/** A presence lock counts while its owner refreshes it (every ~25 s heartbeat). */
export const PRESENCE_FRESH_MS = 90_000;

/**
 * `agt_…9f2c`: the token's prefix (when it has one) and its last 4 characters.
 * Short tokens show no characters at all.
 */
export function maskToken(token: string | undefined): string | undefined {
  const t = (token ?? '').trim();
  if (!t) { return undefined; }
  const prefix = /^[A-Za-z]{2,5}_/.exec(t)?.[0] ?? '';
  const rest = t.length - prefix.length;
  return rest >= 12 ? `${prefix}…${t.slice(-4)}` : `${prefix}••••`;
}

/**
 * Map a task-loop log line to a WebSocket state. The loop does not expose its
 * socket, so the extension reads the lines its WebSocketPoller logs
 * (autodev-cli src/webSocketPoller.ts).
 */
export function classifyLoopLog(line: string): WsSignal | undefined {
  if (typeof line !== 'string' || !line.includes('WS ')) { return undefined; }
  if (/\bWS connected → /.test(line)) { return 'online'; }
  if (/\bWS agent_removed\b/.test(line)) { return 'removed'; }
  if (/\bWS connecting → /.test(line)) { return 'connecting'; }
  if (/\bWS (disconnected from|error \(|upgrade rejected by)/.test(line)) { return 'connecting'; }
  return undefined;
}

function label(value: string | undefined): string | undefined {
  if (typeof value !== 'string') { return undefined; }
  const out = safeDisplayLabel(value);
  return out || undefined;
}

function hostOf(url: string | undefined): string | undefined {
  if (!url) { return undefined; }
  try {
    const host = new URL(url).host;
    return host || undefined;
  } catch {
    return undefined;
  }
}

function sameText(a: string | undefined, b: string | undefined): boolean {
  return !!a && !!b && a.toLowerCase() === b.toLowerCase();
}

// ── Pixel Office ────────────────────────────────────────────────────────────

/** The settings fields the loop connects with (loadSettingsForRoot output, or raw). */
export interface OfficeSettingsSlice {
  wsUrl?: string;
  serverBaseUrl?: string;
  serverApiKey?: string;
  webhookSlug?: string;
}

/** An entry in ~/.autodev/character-folders.json whose path is this folder. */
export interface CharacterFolderHit {
  officeSlug: string;
  agentId: string;
  agentSlug?: string;
  name?: string;
  mode: 'session' | 'loop';
}

export interface PresenceInfo {
  pid: number;
  slug?: string;
  ts: number;
  alive: boolean;
}

export interface OfficeSources {
  settings: OfficeSettingsSlice;
  /** This workspace root's OAuth record, if any. */
  oauth?: StoredOfficeToken;
  /** workspaceState office slug. The secret counts only when it matches. */
  oauthSlug?: string;
  attached: boolean;
  character?: CharacterFolderHit;
  /** This folder is `<office dir>/<character>`. */
  officeFolder?: { officeSlug: string };
  loopState: LoopStateLike;
  ws?: WsSignal;
  presence?: PresenceInfo;
  selfPid: number;
  now: number;
}

export type OfficeSetup = 'folder' | 'attached' | 'office-folder' | 'session';

export interface OfficeConnection {
  connected: boolean;
  /** Where the key the loop uses comes from. */
  source?: 'sign-in' | 'settings';
  setup: OfficeSetup;
  /** Managed by the AutoDev app or `autodev office`: no Disconnect / Switch here. */
  managed: boolean;
  officeSlug?: string;
  officeName?: string;
  agentSlug?: string;
  agentName?: string;
  /** host[:port] the loop connects to. */
  host?: string;
  /** http(s) page for "Open office". */
  officeUrl?: string;
  tokenHint?: string;
  /** True when a self-hosted office (not the default issuer). */
  selfHosted: boolean;
  status: LiveStatus;
  statusLabel: string;
  statusHint?: string;
  note?: string;
  canDisconnect: boolean;
}

interface Binding {
  baseUrl: string;
  token: string;
  endpoint: string;
}

/** Same derivation as loadSettingsForRoot: a parseable wsUrl wins over the three fields. */
function settingsBinding(s: OfficeSettingsSlice): Binding | undefined {
  const parsed = parseWsUrl(s.wsUrl ?? '');
  const baseUrl = parsed ? parsed.serverBaseUrl : (s.serverBaseUrl ?? '');
  const token = parsed ? parsed.serverApiKey : (s.serverApiKey ?? '');
  const endpoint = parsed ? parsed.webhookSlug : (s.webhookSlug ?? '');
  // The loop builds its WebhookPoller only when all three are set (taskLoop.ts).
  if (!baseUrl || !token || !endpoint) { return undefined; }
  return { baseUrl, token, endpoint };
}

/** The OAuth record, when injectOfficeTokenFromSecret would apply it. */
function oauthBinding(oauth: StoredOfficeToken | undefined, slug: string | undefined): Binding | undefined {
  if (!oauth || !slug || oauth.slug !== slug) { return undefined; }
  const parsed = parseWsUrl(oauth.connectUrl);
  if (!parsed || !parsed.serverBaseUrl || !parsed.serverApiKey || !parsed.webhookSlug) { return undefined; }
  return { baseUrl: parsed.serverBaseUrl, token: parsed.serverApiKey, endpoint: parsed.webhookSlug };
}

function webOrigin(url: string): string | undefined {
  let parsed: URL;
  try { parsed = new URL(url); } catch { return undefined; }
  if (parsed.username || parsed.password) { return undefined; }
  const protocol = parsed.protocol === 'wss:' ? 'https:'
    : parsed.protocol === 'ws:' ? 'http:'
    : parsed.protocol;
  if (protocol !== 'https:' && protocol !== 'http:') { return undefined; }
  return `${protocol}//${parsed.host}`;
}

function officePageUrl(origin: string | undefined, slug: string | undefined): string | undefined {
  if (!origin) { return undefined; }
  return slug ? `${origin}/office/${encodeURIComponent(slug)}` : `${origin}/`;
}

/**
 * The one answer to "is this folder connected to an office, which one, and is
 * it live?". Pure: see the module comment for the sources and the precedence.
 */
export function resolveOfficeConnection(src: OfficeSources): OfficeConnection {
  const fromSettings = settingsBinding(src.settings);
  const fromOAuth = oauthBinding(src.oauth, src.oauthSlug);
  const session = src.character?.mode === 'session';
  const setup: OfficeSetup = session ? 'session'
    : src.attached ? 'attached'
    : src.officeFolder ? 'office-folder'
    : 'folder';
  const managed = setup !== 'folder';

  // The key the loop really uses (see the module comment).
  let binding: Binding | undefined;
  let source: OfficeConnection['source'];
  if (fromOAuth && !src.attached) {
    binding = fromOAuth;
    source = 'sign-in';
  } else if (fromSettings) {
    binding = fromSettings;
    source = 'settings';
  }

  const connected = !!binding || session;
  const base: OfficeConnection = {
    connected,
    setup,
    managed,
    selfHosted: false,
    status: 'offline',
    statusLabel: 'Not connected',
    canDisconnect: false,
  };
  if (!connected) { return base; }

  // The OAuth record describes this binding when it carries the same key.
  const oauthDescribes = !!src.oauth && !!binding && src.oauth.accessToken === binding.token;
  const oauth = oauthDescribes ? src.oauth : undefined;
  const character = src.character;
  const characterMatches = !!character && (!binding || !character.agentSlug || sameText(character.agentSlug, binding.endpoint));

  const out: OfficeConnection = { ...base, source };
  out.officeSlug = label(oauth?.slug) ?? (characterMatches ? label(character?.officeSlug) : undefined) ?? label(src.officeFolder?.officeSlug);
  out.officeName = label(oauth?.officeName);
  out.agentSlug = label(binding?.endpoint) ?? label(character?.agentSlug);
  out.agentName = label(oauth?.agentName) ?? (characterMatches ? label(character?.name) : undefined);
  out.host = hostOf(binding?.baseUrl);
  out.tokenHint = maskToken(binding?.token);

  const issuerOrigin = oauth ? webOrigin(oauth.issuer) : undefined;
  const origin = issuerOrigin ?? (binding ? webOrigin(binding.baseUrl) : undefined);
  out.officeUrl = officePageUrl(origin, out.officeSlug);
  out.selfHosted = !!origin && origin !== PIXEL_OFFICE_ISSUER;

  if (source === 'sign-in' && fromSettings
      && (fromSettings.token !== fromOAuth?.token || fromSettings.endpoint !== fromOAuth?.endpoint)) {
    out.note = 'The settings file names a different agent. Your sign-in replaces it when the agent starts.';
  }
  if (managed) {
    out.note = setup === 'office-folder'
      ? 'This folder belongs to an office run by the AutoDev app. Change or disconnect it there.'
      : 'Managed by the AutoDev app. Change or disconnect it there.';
  }

  Object.assign(out, liveStatus(src, binding, setup));
  out.canDisconnect = !managed;
  return out;
}

function liveStatus(
  src: OfficeSources,
  binding: Binding | undefined,
  setup: OfficeSetup,
): Pick<OfficeConnection, 'status' | 'statusLabel' | 'statusHint'> {
  if (!binding) {
    // An own-session character with no binding here: the app's bridge connects it.
    return { status: 'unknown', statusLabel: 'Via the AutoDev app', statusHint: 'Your own session in this folder is the character.' };
  }
  if (src.ws === 'removed') {
    // The loop stops itself after agent_removed; the sidebar keeps this until the next Start.
    return { status: 'offline', statusLabel: 'Removed', statusHint: 'This agent was removed from the office. Sign in again to pick an agent.' };
  }
  const loopActive = src.loopState === 'running' || src.loopState === 'paused' || src.loopState === 'stopping';
  if (loopActive) {
    if (src.loopState === 'stopping') {
      return { status: 'connecting', statusLabel: 'Going offline…' };
    }
    const polling = /^https?:/i.test(binding.baseUrl);
    if (polling || src.ws === 'online') {
      return { status: 'online', statusLabel: 'Online' };
    }
    return { status: 'connecting', statusLabel: 'Connecting…' };
  }
  const p = src.presence;
  const fresh = !!p && p.alive && p.pid > 0 && p.pid !== src.selfPid && src.now - p.ts < PRESENCE_FRESH_MS;
  if (fresh && (!p?.slug || sameText(p.slug, binding.endpoint))) {
    return { status: 'online', statusLabel: 'Online', statusHint: 'Running in another AutoDev window, a terminal, or the AutoDev app.' };
  }
  if (setup === 'session') {
    return { status: 'unknown', statusLabel: 'Via the AutoDev app', statusHint: 'Your own session in this folder is the character.' };
  }
  return {
    status: 'offline',
    statusLabel: 'Offline',
    statusHint: setup === 'folder' ? 'Press Start agent to go online.' : 'Start this character from the AutoDev app.',
  };
}

// ── Gathering (disk + SecretStorage) ────────────────────────────────────────

function canonical(p: string): string {
  const r = path.resolve(p);
  return process.platform === 'win32' ? r.toLowerCase() : r;
}

/** The character-folders.json entry whose path is `root`. */
export function findCharacterFolder(root: string, file: string = characterFoldersPath()): CharacterFolderHit | undefined {
  const want = canonical(root);
  const data = readCharacterFolders(file);
  for (const [officeSlug, agents] of Object.entries(data.offices)) {
    for (const [agentId, entry] of Object.entries(agents)) {
      if (!path.isAbsolute(entry.path) || canonical(entry.path) !== want) { continue; }
      return {
        officeSlug,
        agentId,
        ...(entry.slug ? { agentSlug: entry.slug } : {}),
        ...(entry.name ? { name: entry.name } : {}),
        mode: entry.mode === 'session' ? 'session' : 'loop',
      };
    }
  }
  return undefined;
}

/**
 * `<office dir>/<character>`: the office dir has the `.autodev-office` marker,
 * or sits in the CLI's or the app's default office root.
 */
export function detectOfficeFolder(root: string, home: string = os.homedir()): { officeSlug: string } | undefined {
  const officeDir = path.dirname(path.resolve(root));
  if (officeDir === path.resolve(root)) { return undefined; }
  const slug = path.basename(officeDir);
  if (!slug) { return undefined; }
  try {
    if (fs.existsSync(path.join(officeDir, OFFICE_MARKER))) { return { officeSlug: slug }; }
  } catch { /* unreadable */ }
  const parent = canonical(path.dirname(officeDir));
  const defaults = [path.join(home, '.autodev', 'offices'), path.join(home, '.autodev-app', 'offices')].map(canonical);
  return defaults.includes(parent) ? { officeSlug: slug } : undefined;
}

function defaultPidAlive(pid: number): boolean {
  if (!pid) { return false; }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export interface OfficeLiveInput {
  loopState: LoopStateLike;
  ws?: WsSignal;
  now?: number;
  selfPid?: number;
  /** Home directory for the default office roots (tests). */
  home?: string;
  /** character-folders.json path (tests). */
  characterFoldersFile?: string;
  pidAlive?: (pid: number) => boolean;
}

/** Read every source for `root`. Never throws; a source that cannot be read counts as absent. */
export async function collectOfficeSources(
  context: OAuthWorkspaceContext,
  root: string,
  live: OfficeLiveInput,
): Promise<OfficeSources> {
  const settings = loadSettingsForRoot(root);
  let oauth: StoredOfficeToken | undefined;
  try { oauth = parseStoredOfficeToken(await context.secrets.get(officeSecretKey(root))); } catch { oauth = undefined; }
  const rawSlug = context.workspaceState.get<unknown>(OFFICE_SLUG_STATE_KEY);
  const lock = readPresenceLock(root);
  const pidAlive = live.pidAlive ?? defaultPidAlive;
  let presence: PresenceInfo | undefined;
  if (lock && typeof lock.pid === 'number' && lock.pid > 0) {
    presence = {
      pid: lock.pid,
      ts: typeof lock.ts === 'number' ? lock.ts : 0,
      alive: pidAlive(lock.pid),
      ...(typeof lock.slug === 'string' && lock.slug ? { slug: lock.slug } : {}),
    };
  }
  let character: CharacterFolderHit | undefined;
  try { character = findCharacterFolder(root, live.characterFoldersFile ?? characterFoldersPath(live.home)); } catch { character = undefined; }
  return {
    settings,
    ...(oauth ? { oauth } : {}),
    ...(typeof rawSlug === 'string' && rawSlug.trim() ? { oauthSlug: rawSlug } : {}),
    attached: isAttachedRoot(root),
    ...(character ? { character } : {}),
    ...(() => { const f = detectOfficeFolder(root, live.home); return f ? { officeFolder: f } : {}; })(),
    loopState: live.loopState,
    ...(live.ws ? { ws: live.ws } : {}),
    ...(presence ? { presence } : {}),
    selfPid: live.selfPid ?? process.pid,
    now: live.now ?? Date.now(),
  };
}

// ── SyntheticMem ────────────────────────────────────────────────────────────

/** workspaceState: a hash of the free demo key last fetched here, and when it expires. Not a secret. */
export const MEMORY_DEMO_STATE_KEY = 'autodev.syntheticmem.demo';

export interface DemoMarker {
  keyHash: string;
  expiresAt: number;
}

export function hashKey(key: string): string {
  return createHash('sha256').update(key.trim()).digest('hex');
}

export function demoMarkerFor(key: string, ttlHours: number | undefined, now: number): DemoMarker {
  const hours = typeof ttlHours === 'number' && ttlHours > 0 ? ttlHours : 24;
  return { keyHash: hashKey(key), expiresAt: now + hours * 3_600_000 };
}

export function parseDemoMarker(value: unknown): DemoMarker | undefined {
  if (!value || typeof value !== 'object') { return undefined; }
  const v = value as { keyHash?: unknown; expiresAt?: unknown };
  if (typeof v.keyHash !== 'string' || !/^[a-f0-9]{64}$/.test(v.keyHash)) { return undefined; }
  if (typeof v.expiresAt !== 'number' || !Number.isFinite(v.expiresAt)) { return undefined; }
  return { keyHash: v.keyHash, expiresAt: v.expiresAt };
}

export interface MemoryEntrySlice {
  url?: string;
  bearer?: string;
  enabled: boolean;
}

export interface MemorySources {
  oauth?: StoredMemoryToken;
  entry?: MemoryEntrySlice;
  demo?: DemoMarker;
  now: number;
}

export interface MemoryConnection {
  connected: boolean;
  /** An MCP entry exists but is switched off. */
  off: boolean;
  source?: 'sign-in' | 'key' | 'demo';
  agentName?: string;
  agentId?: string;
  host?: string;
  tokenHint?: string;
  expiresAt?: number;
  expired?: boolean;
  statusLabel: string;
}

/**
 * Same precedence as injectMemoryTokenFromSecret, which runs before every MCP
 * sync: this workspace's OAuth record is written over the MCP entry unless the
 * entry already carries that bearer. Otherwise the MCP entry is what every
 * provider reads.
 */
export function resolveMemoryConnection(src: MemorySources): MemoryConnection {
  const entry = src.entry;
  const oauth = src.oauth;
  if (oauth) {
    if (entry && !entry.enabled && entry.bearer === oauth.accessToken) {
      return { connected: false, off: true, statusLabel: 'Off' };
    }
    return {
      connected: true,
      off: false,
      source: 'sign-in',
      ...(label(oauth.agentName) ? { agentName: label(oauth.agentName) } : {}),
      ...(label(oauth.agentId) ? { agentId: label(oauth.agentId) } : {}),
      ...(hostOf(oauth.mcpUrl) ? { host: hostOf(oauth.mcpUrl) } : {}),
      ...(maskToken(oauth.accessToken) ? { tokenHint: maskToken(oauth.accessToken) } : {}),
      statusLabel: 'Connected',
    };
  }
  if (!entry || !entry.bearer) {
    return { connected: false, off: false, statusLabel: 'Not connected' };
  }
  if (!entry.enabled) {
    return { connected: false, off: true, statusLabel: 'Off' };
  }
  const demo = src.demo && src.demo.keyHash === hashKey(entry.bearer) ? src.demo : undefined;
  const out: MemoryConnection = {
    connected: true,
    off: false,
    source: demo ? 'demo' : 'key',
    ...(hostOf(entry.url) ? { host: hostOf(entry.url) } : {}),
    ...(maskToken(entry.bearer) ? { tokenHint: maskToken(entry.bearer) } : {}),
    statusLabel: demo ? 'Demo key' : 'Connected',
  };
  if (demo) {
    out.expiresAt = demo.expiresAt;
    out.expired = src.now >= demo.expiresAt;
    if (out.expired) { out.statusLabel = 'Demo expired'; }
  }
  return out;
}

function bearerOf(entry: unknown): string | undefined {
  if (!entry || typeof entry !== 'object') { return undefined; }
  const headers = (entry as { headers?: unknown }).headers;
  if (!headers || typeof headers !== 'object') { return undefined; }
  const h = headers as Record<string, unknown>;
  const raw = h.Authorization ?? h.authorization;
  if (typeof raw !== 'string') { return undefined; }
  const match = /^Bearer\s+(\S+)$/i.exec(raw.trim());
  return match ? match[1] : undefined;
}

export async function collectMemorySources(
  context: OAuthWorkspaceContext,
  root: string,
  now: number = Date.now(),
): Promise<MemorySources> {
  let oauth: StoredMemoryToken | undefined;
  try { oauth = parseStoredMemoryToken(await context.secrets.get(memorySecretKey(root))); } catch { oauth = undefined; }
  let entry: MemoryEntrySlice | undefined;
  try {
    const catalog = remoteCatalogEntry('syntheticmem');
    const raw = catalog ? loadProjectUserMcp(root)[catalog.id] : undefined;
    if (raw) {
      const url = (raw as { url?: unknown }).url;
      const bearer = bearerOf(raw);
      entry = {
        enabled: (raw as { enabled?: unknown }).enabled !== false,
        ...(typeof url === 'string' && url ? { url } : {}),
        ...(bearer ? { bearer } : {}),
      };
    }
  } catch { entry = undefined; }
  const demo = parseDemoMarker(context.workspaceState.get<unknown>(MEMORY_DEMO_STATE_KEY));
  return {
    ...(oauth ? { oauth } : {}),
    ...(entry ? { entry } : {}),
    ...(demo ? { demo } : {}),
    now,
  };
}
