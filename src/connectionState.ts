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
import { readJsonConfig } from 'autodev-cli/core/jsoncFile';
import { loadSettingsForRoot, parseWsUrl, readRawSettings, settingsWritePath } from 'autodev-cli/core/settingsLoader';
import { readPresenceLock } from 'autodev-cli/presenceGuard';
import {
  memorySecretKey,
  officeSecretKey,
  OFFICE_SLUG_STATE_KEY,
  OFFICE_WEB_HINT_STATE_KEY,
  parseStoredMemoryToken,
  parseStoredOfficeToken,
  PIXEL_OFFICE_ISSUER,
  safeDisplayLabel,
  type StoredMemoryToken,
  type StoredOfficeToken,
} from './oauthClient';
import type { OAuthWorkspaceContext } from './oauthWorkspace';

// ── Shared ──────────────────────────────────────────────────────────────────

/**
 * - stale:    this window's loop is still connected with the previous binding (restart to switch).
 * - rejected: the office refused the key (HTTP 401/403 on the WebSocket upgrade).
 */
export type LiveStatus = 'online' | 'connecting' | 'offline' | 'unknown' | 'stale' | 'rejected';

/**
 * What this window's loop said about its WebSocket, from its log lines.
 * `host` and `slug` say which binding the socket uses: the loop reads
 * settings once, at Start, so after a switch they can name the old one.
 */
export interface WsSignal {
  state: 'connecting' | 'online' | 'removed' | 'rejected';
  /** `host:port` (or the URL) from the line. */
  host?: string;
  /** The agent endpoint the socket uses. */
  slug?: string;
}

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

// The exact lines autodev-cli's WebSocketPoller logs (src/webSocketPoller.ts).
// The loop passes them to the host unprefixed: `(msg) => callbacks.log(msg)`.
// Each pattern matches a WHOLE line, so text echoed from a task or a steer
// (`WS task received: "…"`, `WS steer received: "…"`), a second line inside
// such text, or `WS agent_removed frame for a different agent — ignored`
// never counts.
const WS_CONNECTING = /^WS connecting → (\S+) \(slug: ([^()\s]+)\)$/;
const WS_CONNECTED = /^WS connected → (\S+) \(slug: ([^()\s]+)\)$/;
const WS_REJECTED = /^WS upgrade rejected by (\S+): "([^"]*)" — reconnecting in \d+ms$/;
const WS_ERROR = /^WS error \((\S+)\): .* — reconnecting in \d+ms$/;
const WS_DISCONNECTED = /^WS disconnected from (\S+) — reconnecting$/;
const WS_HEARTBEAT = /^WS heartbeat timeout \(no pong for \d+s\) — forcing reconnect$/;
const WS_REMOVED = /^WS agent_removed — this character was removed from the office \(.*\); not reconnecting\.$/;

/**
 * Map one task-loop log line to a WebSocket event. The loop does not expose
 * its socket, so this is the live office status. Undefined for every other line.
 */
export function classifyLoopLog(line: string): WsSignal | undefined {
  if (typeof line !== 'string' || !line.startsWith('WS ') || /[\r\n]/.test(line)) { return undefined; }
  let m = WS_CONNECTED.exec(line);
  if (m) { return { state: 'online', host: m[1], slug: m[2] }; }
  m = WS_CONNECTING.exec(line);
  if (m) { return { state: 'connecting', host: m[1], slug: m[2] }; }
  m = WS_REJECTED.exec(line);
  if (m) { return { state: /\b(401|403)\b/.test(m[2]) ? 'rejected' : 'connecting', host: m[1] }; }
  m = WS_ERROR.exec(line) ?? WS_DISCONNECTED.exec(line);
  if (m) { return { state: 'connecting', host: m[1] }; }
  if (WS_HEARTBEAT.test(line)) { return { state: 'connecting' }; }
  if (WS_REMOVED.test(line)) { return { state: 'removed' }; }
  return undefined;
}

/**
 * Fold a new event into what is known about this window's socket. Lines that
 * do not name the binding (error, disconnect, removed) keep the host and slug
 * of the connect line before them.
 */
export function mergeWsSignal(previous: WsSignal | undefined, next: WsSignal): WsSignal {
  return {
    state: next.state,
    ...((next.host ?? previous?.host) ? { host: next.host ?? previous?.host } : {}),
    ...((next.slug ?? previous?.slug) ? { slug: next.slug ?? previous?.slug } : {}),
  };
}

const DEFAULT_PORTS: Record<string, string> = { 'wss:': '443', 'https:': '443', 'ws:': '80', 'http:': '80' };

/** `host:port` for a URL, or for a bare `host:port`. Lower-case. */
export function hostKey(value: string | undefined): string | undefined {
  if (!value) { return undefined; }
  if (value.includes('://')) {
    try {
      const u = new URL(value);
      return `${u.hostname}:${u.port || DEFAULT_PORTS[u.protocol] || ''}`.toLowerCase();
    } catch {
      return undefined;
    }
  }
  return value.toLowerCase();
}

/** Office character for an MCP-only folder: agent name, then session name, then endpoint. */
export function mcpCharacterName(parts: {
  agentName?: string;
  sessionName?: string;
  agentSlug?: string;
}): string | undefined {
  for (const value of [parts.agentName, parts.sessionName, parts.agentSlug]) {
    if (typeof value !== 'string') { continue; }
    const trimmed = safeDisplayLabel(value);
    if (trimmed) { return trimmed; }
  }
  return undefined;
}

/** Status line for a folder connected with `autodev connect --mcp-only`. */
export function mcpOnlyStatusLine(character: string | undefined): string {
  const who = (character ?? '').trim();
  return who ? `Connected as ${who} via MCP (no loop)` : 'Connected via MCP (no loop)';
}

/**
 * Warning for the manual Start loop action. The loop still starts if the user
 * confirms; this only says it would be a second agent next to their session.
 */
export function mcpOnlyStartWarning(character: string | undefined): string {
  return `${mcpOnlyStatusLine(character)}. Starting the loop will run a second agent alongside your session.`;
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
  /** `autodev connect --mcp-only`. Strict true; absent means a normal loop folder. */
  mcpOnly?: boolean;
  /** Display name from `autodev connect --session-name`, when set. */
  sessionName?: string;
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

/** Office web page learned from a pasted setup URL (OFFICE_WEB_HINT_STATE_KEY). */
export interface OfficeWebHint {
  origin: string;
  officeSlug?: string;
  /** The agent endpoint that paste bound. The hint counts only for that binding. */
  endpoint: string;
}

export interface OfficeSources {
  settings: OfficeSettingsSlice;
  /**
   * The CLI can rewrite `.autodev/settings.json` (missing, or plain JSON). A
   * JSONC or broken file makes injectOfficeTokenFromSecret's write fail, so the
   * OAuth record cannot win. Default true.
   */
  settingsWritable?: boolean;
  /** Raw `serverBaseUrl` in settings.json: a pasted setup URL stores the office web URL there. */
  rawServerBaseUrl?: string;
  webHint?: OfficeWebHint;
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
  /** The binding this window's loop read at Start (base URL and agent endpoint). */
  loopBinding?: { host: string; slug: string };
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
  /** Online through another process's presence lock (same freshness rule everywhere). */
  onlineElsewhere: boolean;
  /** When that presence lock goes stale (epoch ms): the sidebar re-checks then, once. */
  presenceUntil?: number;
  /** The running loop uses an older binding: offer to restart it. */
  canRestart: boolean;
  /**
   * `mcpOnly` and the in-editor loop is not running. The user's session is the
   * agent. `statusHint` is "Connected as <character> via MCP (no loop)".
   */
  viaMcp?: boolean;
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

function sameHost(a: string | undefined, b: string | undefined): boolean {
  const ka = hostKey(a);
  const kb = hostKey(b);
  return !!ka && !!kb && ka === kb;
}

/** The office web page: its own record first, never a guess from the WebSocket host. */
function officeWebOrigin(
  src: OfficeSources,
  binding: Binding | undefined,
  oauth: StoredOfficeToken | undefined,
): string | undefined {
  if (oauth) { return webOrigin(oauth.webUrl ?? '') ?? webOrigin(oauth.issuer); }
  const hint = src.webHint;
  if (hint && binding && sameText(hint.endpoint, binding.endpoint)) {
    const origin = webOrigin(hint.origin);
    if (origin) { return origin; }
  }
  if (src.rawServerBaseUrl && /^https?:\/\//i.test(src.rawServerBaseUrl)) {
    const origin = webOrigin(src.rawServerBaseUrl);
    if (origin) { return origin; }
  }
  // The hosted office serves its WebSocket on its own host: that one is known.
  if (binding && sameHost(binding.baseUrl, PIXEL_OFFICE_ISSUER)) { return PIXEL_OFFICE_ISSUER; }
  return undefined;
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

  // The key the loop really uses (see the module comment). The OAuth record
  // wins only where the in-editor Start injects it: a plain folder whose
  // settings.json the CLI can rewrite. The app runs attached and office
  // folders from settings.json.
  let binding: Binding | undefined;
  let source: OfficeConnection['source'];
  if (fromOAuth && setup === 'folder' && src.settingsWritable !== false) {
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
    onlineElsewhere: false,
    canRestart: false,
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

  if (!out.officeSlug && src.webHint && binding && sameText(src.webHint.endpoint, binding.endpoint)) {
    out.officeSlug = label(src.webHint.officeSlug);
  }
  const origin = officeWebOrigin(src, binding, oauth);
  out.officeUrl = officePageUrl(origin, out.officeSlug);
  out.selfHosted = origin ? origin !== PIXEL_OFFICE_ISSUER : !!binding && !sameHost(binding.baseUrl, PIXEL_OFFICE_ISSUER);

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
  const loopActive = src.loopState === 'running' || src.loopState === 'paused' || src.loopState === 'stopping';
  // mcpOnly: the user's own session is the agent. A loop they started on purpose
  // still wins, and a removed agent is still removed. A fresh ws-presence.lock is
  // never the MCP bridge (mcp-operate does not write it): only a loop does — in a
  // terminal, the AutoDev app or another window — so that "Online elsewhere"
  // stays, with its presence timer and the disconnect warning.
  if (src.settings.mcpOnly === true && setup === 'folder' && !loopActive && !out.onlineElsewhere && out.statusLabel !== 'Removed') {
    const who = mcpCharacterName({
      agentName: out.agentName,
      sessionName: src.settings.sessionName,
      agentSlug: out.agentSlug,
    });
    out.viaMcp = true;
    out.status = 'unknown';
    out.statusLabel = 'Via MCP';
    out.statusHint = mcpOnlyStatusLine(who);
    out.onlineElsewhere = false;
    out.presenceUntil = undefined;
  }
  out.canDisconnect = !managed;
  out.canRestart = out.status === 'stale' && !managed;
  return out;
}

/** The socket this window's loop reported belongs to `binding` (same agent, same host). */
function wsDescribes(ws: WsSignal, binding: Binding): boolean {
  if (ws.slug && !sameText(ws.slug, binding.endpoint)) { return false; }
  if (ws.host && !sameHost(ws.host, binding.baseUrl)) { return false; }
  return true;
}

type LiveFields = Pick<OfficeConnection, 'status' | 'statusLabel' | 'statusHint' | 'onlineElsewhere' | 'presenceUntil'>;

function liveStatus(src: OfficeSources, binding: Binding | undefined, setup: OfficeSetup): LiveFields {
  const live = (status: LiveStatus, statusLabel: string, statusHint?: string): LiveFields => ({
    status, statusLabel, onlineElsewhere: false, ...(statusHint ? { statusHint } : {}),
  });
  if (!binding) {
    // An own-session character with no binding here: the app's bridge connects it.
    return live('unknown', 'Via the AutoDev app', 'Your own session in this folder is the character.');
  }
  const ws = src.ws && wsDescribes(src.ws, binding) ? src.ws : undefined;
  if (ws?.state === 'removed') {
    // The loop stops itself after agent_removed. Only while this binding is the removed agent.
    return live('offline', 'Removed', 'This agent was removed from the office. Sign in again to pick an agent.');
  }
  const loopActive = src.loopState === 'running' || src.loopState === 'paused' || src.loopState === 'stopping';
  if (loopActive) {
    if (src.loopState === 'stopping') {
      return live('connecting', 'Going offline…');
    }
    // The loop read its binding once, at Start. Its socket's own lines say which
    // binding it uses; before the first line (or for HTTP polling, which logs
    // none) the binding it read at Start does.
    const running = src.ws?.slug || src.ws?.host ? src.ws : src.loopBinding;
    if ((src.ws && !ws) || (running && !wsDescribes(running as WsSignal, binding))) {
      return live('stale', 'Restart to switch', 'The agent is still online with the previous office. Restart it to use this one.');
    }
    if (ws?.state === 'rejected') {
      return live('rejected', 'Key rejected', 'The office refused this agent\'s key. Sign in again.');
    }
    const polling = /^https?:/i.test(binding.baseUrl);
    if (polling || ws?.state === 'online') {
      return live('online', 'Online');
    }
    return live('connecting', 'Connecting…');
  }
  const p = src.presence;
  const until = p ? p.ts + PRESENCE_FRESH_MS : 0;
  const fresh = !!p && p.alive && p.pid > 0 && p.pid !== src.selfPid && src.now < until;
  if (fresh && (!p?.slug || sameText(p.slug, binding.endpoint))) {
    return {
      ...live('online', 'Online', 'Running in another AutoDev window, a terminal, or the AutoDev app.'),
      onlineElsewhere: true,
      presenceUntil: until,
    };
  }
  if (setup === 'session') {
    return live('unknown', 'Via the AutoDev app', 'Your own session in this folder is the character.');
  }
  return live('offline', 'Offline', setup === 'folder'
    ? 'The agent is not running. Press Start agent to bring it online.'
    : 'The agent is not running. Start this character from the AutoDev app.');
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

export function parseWebHint(value: unknown): OfficeWebHint | undefined {
  if (!value || typeof value !== 'object') { return undefined; }
  const v = value as { origin?: unknown; officeSlug?: unknown; endpoint?: unknown };
  if (typeof v.origin !== 'string' || !/^https?:\/\//i.test(v.origin)) { return undefined; }
  if (typeof v.endpoint !== 'string' || !v.endpoint.trim()) { return undefined; }
  return {
    origin: v.origin,
    endpoint: v.endpoint,
    ...(typeof v.officeSlug === 'string' && v.officeSlug.trim() ? { officeSlug: v.officeSlug } : {}),
  };
}

/**
 * What a pasted setup URL says about the office web app: its origin and,
 * from `/offices/<slug>/`, the office slug. Never the query (the signature).
 */
export function webHintFromSetupUrl(setupUrl: string, endpoint: string): OfficeWebHint | undefined {
  let u: URL;
  try { u = new URL(setupUrl); } catch { return undefined; }
  if ((u.protocol !== 'https:' && u.protocol !== 'http:') || u.username || u.password || !endpoint) { return undefined; }
  const slug = /\/offices\/([^/]+)\//.exec(u.pathname)?.[1];
  let officeSlug: string | undefined;
  try { officeSlug = slug ? decodeURIComponent(slug) : undefined; } catch { officeSlug = undefined; }
  return { origin: u.origin, endpoint, ...(officeSlug ? { officeSlug } : {}) };
}

export interface OfficeLiveInput {
  loopState: LoopStateLike;
  ws?: WsSignal;
  loopBinding?: { host: string; slug: string };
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
  let settingsWritable = true;
  try {
    const read = readJsonConfig(settingsWritePath(root));
    settingsWritable = read.ok && read.plainJson;
  } catch { settingsWritable = false; }
  let rawServerBaseUrl: string | undefined;
  try {
    const raw = readRawSettings(root).serverBaseUrl;
    if (typeof raw === 'string' && raw) { rawServerBaseUrl = raw; }
  } catch { rawServerBaseUrl = undefined; }
  const webHint = parseWebHint(context.workspaceState.get<unknown>(OFFICE_WEB_HINT_STATE_KEY));
  return {
    settings,
    settingsWritable,
    ...(rawServerBaseUrl ? { rawServerBaseUrl } : {}),
    ...(webHint ? { webHint } : {}),
    ...(oauth ? { oauth } : {}),
    ...(typeof rawSlug === 'string' && rawSlug.trim() ? { oauthSlug: rawSlug } : {}),
    attached: isAttachedRoot(root),
    ...(character ? { character } : {}),
    ...(() => { const f = detectOfficeFolder(root, live.home); return f ? { officeFolder: f } : {}; })(),
    loopState: live.loopState,
    ...(live.ws ? { ws: live.ws } : {}),
    ...(live.loopBinding ? { loopBinding: live.loopBinding } : {}),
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
