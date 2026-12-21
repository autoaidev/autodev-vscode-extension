import { createHash, randomBytes, timingSafeEqual } from 'crypto';
import * as http from 'http';

// ---------------------------------------------------------------------------
// AutoDev public OAuth client (VS Code extension).
//
// Shared contract — authorization code + PKCE (S256), no client secret:
//   client_id: autodev-vscode
//   GET  {issuer}/oauth/authorize
//        ?response_type=code&client_id=autodev-vscode&redirect_uri=…
//        &state=…&code_challenge=…&code_challenge_method=S256
//        &scope=office|memory
//   POST {issuer}/oauth/token
//        grant_type=authorization_code&code&code_verifier&redirect_uri&client_id
//
// This extension only requests `office` (Pixel Office agent connection) and
// `memory` (SyntheticMem). `account` is the desktop app's scope.
//
// Pixel Office `office` token (fully specified):
//   { access_token, token_type: 'Bearer', office: {slug, name},
//     agent: {slug, name}, api_url, ws_url }
//   access_token is the agent connection key today's `connect` writes
//   (the `token` query on ws_url / serverApiKey).
//
// SyntheticMem `memory` token — the task text was truncated after "{".
// It is read as the same shape, with the MCP endpoint in place of ws_url:
//   { access_token, token_type: 'Bearer', memory?: {slug, name},
//     api_url?, mcp_url? }
//   access_token is the bearer key the SyntheticMem MCP entry stores
//   (the same key a pasted agt_… value becomes). mcp_url overrides the
//   catalog endpoint when the server sends one.
// ---------------------------------------------------------------------------

export const OAUTH_CLIENT_ID = 'autodev-vscode';

/** Authorization codes live 5 minutes on the server (shared contract). */
export const CODE_TTL_MS = 5 * 60 * 1000;

/**
 * How long this client keeps the PKCE verifier. The 5-minute code lifetime
 * starts when the user consents, which is after they sign in, so the waiter
 * has to outlive the code itself.
 */
export const PENDING_TTL_MS = 15 * 60 * 1000;

/** IDE redirects from the shared allow-list. Exact strings, nothing else. */
export const IDE_REDIRECT_URIS = [
  'vscode://autoaidev.autoaidev/connect',
  'vscode-insiders://autoaidev.autoaidev/connect',
  'cursor://autoaidev.autoaidev/connect',
  'windsurf://autoaidev.autoaidev/connect',
] as const;

export const PIXEL_OFFICE_ISSUER = 'https://app.pixeloffice.org';
export const SYNTHETICMEM_ISSUER = 'https://syntheticmem.com';

export type OAuthScope = 'office' | 'memory';

export class OAuthProtocolError extends Error {
  readonly oauthError?: string;
  constructor(message: string, oauthError?: string) {
    super(message);
    this.name = 'OAuthProtocolError';
    this.oauthError = oauthError;
  }
}

export interface OfficeToken {
  access_token: string;
  token_type: 'Bearer';
  office: { slug: string; name: string };
  agent: { slug: string; name: string };
  api_url: string;
  ws_url: string;
}

export interface MemoryToken {
  access_token: string;
  token_type: 'Bearer';
  api_url?: string;
  mcp_url?: string;
  memory?: { slug: string; name: string };
}

export interface CallbackResult {
  code?: string;
  state?: string;
  error?: string;
  errorDescription?: string;
}

export interface PendingAuth {
  state: string;
  codeVerifier: string;
  redirectUri: string;
  clientId: string;
  scope: OAuthScope;
  tokenUrl: string;
  createdAt: number;
}

export interface StartedAuth extends PendingAuth {
  codeChallenge: string;
  authorizeUrl: string;
}

const IDE_REDIRECT_SET = new Set<string>(IDE_REDIRECT_URIS);
// Port is matched as text. `URL` hides the default port (80), which would
// reject a legal `http://127.0.0.1:80/callback`.
const LOOPBACK_REDIRECT = /^http:\/\/127\.0\.0\.1:([1-9]\d*)\/callback$/;

/** base64url without padding (RFC 7636 / RFC 4648 §5). */
export function base64url(bytes: Buffer): string {
  return bytes.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function createPkce(): { verifier: string; challenge: string } {
  // 32 bytes → 43 chars, inside the 43–128 unreserved-character range.
  const verifier = base64url(randomBytes(32));
  const challenge = base64url(createHash('sha256').update(verifier).digest());
  return { verifier, challenge };
}

export function createOAuthState(): string {
  return base64url(randomBytes(32));
}

export function timingSafeStringEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) { return false; }
  return timingSafeEqual(ab, bb);
}

/**
 * Exact-match allow-list from the shared contract.
 * Loopback is only `http://127.0.0.1:<port>/callback` (RFC 8252) — not
 * localhost, not IPv6, not https, no extra path, query, or fragment.
 */
export function isAllowedRedirectUri(uri: string): boolean {
  if (IDE_REDIRECT_SET.has(uri)) { return true; }
  const match = LOOPBACK_REDIRECT.exec(uri);
  if (!match || match[1].length > 5) { return false; }
  const port = Number(match[1]);
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

export function ideRedirectUri(uriScheme: string): string | undefined {
  const uri = `${uriScheme}://autoaidev.autoaidev/connect`;
  return isAllowedRedirectUri(uri) ? uri : undefined;
}

export type RedirectChoice =
  | { kind: 'ide'; redirectUri: string }
  | { kind: 'loopback' };

/**
 * Prefer the editor URI whenever this app's scheme is on the allow-list.
 * VS Code delivers that URI to the extension host, including a remote or WSL
 * host. Loopback is only for an editor whose scheme is not on the list.
 * A remote loopback must be turned into a client-reachable 127.0.0.1 URL
 * (vscode.env.asExternalUri) by the caller — the extension host's own
 * 127.0.0.1 is not the browser's.
 */
export function chooseRedirect(env: {
  uriScheme: string;
  remoteName?: string;
  uiKind: 'desktop' | 'web';
}): RedirectChoice {
  void env.remoteName;
  void env.uiKind;
  const uri = ideRedirectUri(env.uriScheme);
  if (uri) { return { kind: 'ide', redirectUri: uri }; }
  return { kind: 'loopback' };
}

/**
 * Origin only. The contract paths are always /oauth/authorize and /oauth/token.
 * https is required. http is only allowed for a local office at 127.0.0.1 —
 * the token request sends the PKCE verifier and receives the access token.
 */
export function issuerOrigin(input: string): string {
  const trimmed = input.trim();
  let parsed: URL;
  try { parsed = new URL(trimmed); } catch {
    throw new OAuthProtocolError('Enter the office address, including https://.');
  }
  if (parsed.username || parsed.password) {
    throw new OAuthProtocolError('The office address must not include a username or password.');
  }
  const localHttp = parsed.protocol === 'http:' && parsed.hostname === '127.0.0.1';
  if (parsed.protocol !== 'https:' && !localHttp) {
    throw new OAuthProtocolError('The office address must be https://. A local office can be http://127.0.0.1.');
  }
  return parsed.origin;
}

export function authorizeEndpoint(issuer: string): string {
  return `${issuerOrigin(issuer)}/oauth/authorize`;
}

export function tokenEndpoint(issuer: string): string {
  return `${issuerOrigin(issuer)}/oauth/token`;
}

export function buildAuthorizeUrl(args: {
  issuer: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
  scope: OAuthScope;
}): string {
  if (!isAllowedRedirectUri(args.redirectUri)) {
    throw new OAuthProtocolError('Redirect URI is not allow-listed for autodev-vscode.');
  }
  const url = new URL(authorizeEndpoint(args.issuer));
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', OAUTH_CLIENT_ID);
  url.searchParams.set('redirect_uri', args.redirectUri);
  url.searchParams.set('state', args.state);
  url.searchParams.set('code_challenge', args.codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('scope', args.scope);
  return url.toString();
}

export function startAuth(opts: {
  scope: OAuthScope;
  issuer: string;
  redirectUri: string;
  now?: number;
  pkce?: { verifier: string; challenge: string };
  state?: string;
}): StartedAuth {
  if (opts.scope !== 'office' && opts.scope !== 'memory') {
    throw new OAuthProtocolError('AutoDev for VS Code only requests the office or memory scope.');
  }
  const pkce = opts.pkce ?? createPkce();
  const state = opts.state ?? createOAuthState();
  const tokenUrl = tokenEndpoint(opts.issuer);
  const authorizeUrl = buildAuthorizeUrl({
    issuer: opts.issuer,
    redirectUri: opts.redirectUri,
    state,
    codeChallenge: pkce.challenge,
    scope: opts.scope,
  });
  return {
    state,
    codeVerifier: pkce.verifier,
    codeChallenge: pkce.challenge,
    redirectUri: opts.redirectUri,
    clientId: OAUTH_CLIENT_ID,
    scope: opts.scope,
    tokenUrl,
    authorizeUrl,
    createdAt: opts.now ?? Date.now(),
  };
}

/** application/x-www-form-urlencoded body. No client_secret — public client. */
export function tokenRequestBody(args: {
  code: string;
  codeVerifier: string;
  redirectUri: string;
  clientId?: string;
}): string {
  const body = new URLSearchParams();
  body.set('grant_type', 'authorization_code');
  body.set('code', args.code);
  body.set('code_verifier', args.codeVerifier);
  body.set('redirect_uri', args.redirectUri);
  body.set('client_id', args.clientId ?? OAUTH_CLIENT_ID);
  return body.toString();
}

export function parseOAuthCallback(search: string): CallbackResult {
  const raw = search.startsWith('?') ? search.slice(1) : search;
  const q = new URLSearchParams(raw);
  const code = q.get('code') ?? undefined;
  const state = q.get('state') ?? undefined;
  const error = q.get('error') ?? undefined;
  const errorDescription = q.get('error_description') ?? undefined;
  return {
    code: code && code.length > 0 ? code : undefined,
    state: state && state.length > 0 ? state : undefined,
    error: error && error.length > 0 ? error : undefined,
    errorDescription: errorDescription && errorDescription.length > 0 ? errorDescription : undefined,
  };
}

export class MemoryPendingAuth {
  private readonly map = new Map<string, PendingAuth>();

  put(pending: PendingAuth): void {
    this.map.set(pending.state, pending);
  }

  /** Single use. Entries older than {@link PENDING_TTL_MS} are dropped. */
  take(state: string, now: number): PendingAuth | undefined {
    const pending = this.map.get(state);
    if (!pending) { return undefined; }
    this.map.delete(state);
    if (now - pending.createdAt >= PENDING_TTL_MS) { return undefined; }
    return pending;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function requireHttpUrl(value: unknown, label: string, protocols: readonly string[]): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new OAuthProtocolError(`Token response is missing ${label}.`);
  }
  let parsed: URL;
  try { parsed = new URL(value.trim()); } catch {
    throw new OAuthProtocolError(`Token response ${label} is not a URL.`);
  }
  if (!protocols.includes(parsed.protocol)) {
    throw new OAuthProtocolError(`Token response ${label} uses a scheme that is not allowed.`);
  }
  if (parsed.username || parsed.password) {
    throw new OAuthProtocolError(`Token response ${label} must not include credentials.`);
  }
  return value.trim();
}

function optionalHttpUrl(value: unknown, label: string, protocols: readonly string[]): string | undefined {
  if (value == null || value === '') { return undefined; }
  return requireHttpUrl(value, label, protocols);
}

function assertBearer(obj: Record<string, unknown>): void {
  const tokenType = obj.token_type;
  if (typeof tokenType !== 'string' || tokenType.toLowerCase() !== 'bearer') {
    throw new OAuthProtocolError('Token response token_type must be Bearer.');
  }
}

function namedRef(value: unknown, label: string, slugRequired: boolean): { slug: string; name: string } | undefined {
  if (value == null) {
    if (slugRequired) { throw new OAuthProtocolError(`Token response is missing ${label}.`); }
    return undefined;
  }
  if (!isRecord(value)) { throw new OAuthProtocolError(`Token response ${label} is not an object.`); }
  const slug = typeof value.slug === 'string' ? value.slug.trim() : '';
  const name = typeof value.name === 'string' ? value.name.trim() : '';
  if (slugRequired && !slug) { throw new OAuthProtocolError(`Token response ${label}.slug is missing.`); }
  if (!slug && !name) { return undefined; }
  return { slug, name };
}

export function parseOfficeToken(json: unknown): OfficeToken {
  if (!isRecord(json)) { throw new OAuthProtocolError('Token response was not a JSON object.'); }
  if (typeof json.error === 'string' && json.error) {
    throw new OAuthProtocolError(oauthErrorMessage(json.error, typeof json.error_description === 'string' ? json.error_description : undefined), json.error);
  }
  assertBearer(json);
  const accessToken = json.access_token;
  if (typeof accessToken !== 'string' || accessToken.trim().length === 0) {
    throw new OAuthProtocolError('Token response is missing access_token.');
  }
  const office = namedRef(json.office, 'office', true);
  const agent = namedRef(json.agent, 'agent', true);
  if (!office || !agent) { throw new OAuthProtocolError('Token response is missing office or agent.'); }
  return {
    access_token: accessToken.trim(),
    token_type: 'Bearer',
    office,
    agent,
    api_url: requireHttpUrl(json.api_url, 'api_url', ['https:', 'http:']),
    ws_url: requireHttpUrl(json.ws_url, 'ws_url', ['wss:', 'ws:']),
  };
}

export function parseMemoryToken(json: unknown): MemoryToken {
  if (!isRecord(json)) { throw new OAuthProtocolError('Token response was not a JSON object.'); }
  if (typeof json.error === 'string' && json.error) {
    throw new OAuthProtocolError(oauthErrorMessage(json.error, typeof json.error_description === 'string' ? json.error_description : undefined), json.error);
  }
  assertBearer(json);
  const accessToken = json.access_token;
  if (typeof accessToken !== 'string' || accessToken.trim().length === 0) {
    throw new OAuthProtocolError('Token response is missing access_token.');
  }
  const memory = namedRef(json.memory, 'memory', false) ?? namedRef(json.agent, 'agent', false);
  return {
    access_token: accessToken.trim(),
    token_type: 'Bearer',
    api_url: optionalHttpUrl(json.api_url, 'api_url', ['https:', 'http:']),
    mcp_url: optionalHttpUrl(json.mcp_url, 'mcp_url', ['https:', 'http:']),
    memory,
  };
}

/**
 * MCP URL to store for a memory token.
 * Returns undefined when the client should keep the SyntheticMem catalog URL.
 * A server-supplied mcp_url must be the same origin as the issuer that minted
 * the token — otherwise the bearer would be sent to whatever host the JSON named.
 * A custom issuer that omits mcp_url must not fall through to the public catalog.
 */
export function resolveMemoryMcpUrl(token: MemoryToken, issuer: string): string | undefined {
  const origin = issuerOrigin(issuer);
  if (!token.mcp_url) {
    if (origin !== SYNTHETICMEM_ISSUER) {
      throw new OAuthProtocolError('This sign-in server did not return an MCP address.');
    }
    return undefined;
  }
  let parsed: URL;
  try { parsed = new URL(token.mcp_url); } catch {
    throw new OAuthProtocolError('Memory token mcp_url is not a URL.');
  }
  if (parsed.username || parsed.password || parsed.origin !== origin) {
    throw new OAuthProtocolError('Memory token mcp_url does not match the sign-in server.');
  }
  return token.mcp_url;
}

/** Token URL this client is willing to POST a code and verifier to. */
export function isTrustedTokenEndpoint(tokenUrl: string): boolean {
  let parsed: URL;
  try { parsed = new URL(tokenUrl); } catch { return false; }
  if (parsed.username || parsed.password) { return false; }
  if (parsed.pathname !== '/oauth/token') { return false; }
  if (parsed.search !== '' || parsed.hash !== '') { return false; }
  if (parsed.protocol === 'https:') { return true; }
  return parsed.protocol === 'http:' && parsed.hostname === '127.0.0.1';
}

/**
 * wsUrl passed to today's connect (`applyWsUrl`). The access_token is the
 * agent connection key, so it is what the `token` query must carry. When the
 * server already embedded that exact key, the original ws_url string is kept.
 */
export function officeConnectUrl(token: OfficeToken): string {
  if (/[\\\s@]/.test(token.ws_url)) {
    throw new OAuthProtocolError('Office token ws_url is not a plain WebSocket URL.');
  }
  let parsed: URL;
  try { parsed = new URL(token.ws_url); } catch {
    throw new OAuthProtocolError('Office token ws_url is not a URL.');
  }
  if (parsed.username || parsed.password) {
    throw new OAuthProtocolError('Office token ws_url must not include credentials.');
  }
  if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
    throw new OAuthProtocolError('Office token ws_url must be a ws:// or wss:// URL.');
  }
  let apiProtocol = '';
  try { apiProtocol = new URL(token.api_url).protocol; } catch { apiProtocol = ''; }
  if (apiProtocol === 'https:' && parsed.protocol !== 'wss:') {
    throw new OAuthProtocolError('Office token ws_url must be wss:// when the API is https.');
  }
  const endpointValues = parsed.searchParams.getAll('endpoint');
  const tokenValues = parsed.searchParams.getAll('token');
  const endpoint = (endpointValues.length === 1 ? endpointValues[0] : '') || token.agent.slug;
  if (!endpoint) { throw new OAuthProtocolError('Office token is missing an agent endpoint.'); }
  const singleCleanToken = tokenValues.length === 1
    && tokenValues[0] === token.access_token
    && endpointValues.length === 1;
  if (singleCleanToken) { return token.ws_url; }
  parsed.searchParams.delete('token');
  parsed.searchParams.delete('endpoint');
  parsed.searchParams.set('token', token.access_token);
  parsed.searchParams.set('endpoint', endpoint);
  return parsed.toString();
}

function oauthErrorMessage(error: string, _description: string | undefined): string {
  if (error === 'access_denied') { return 'Sign-in cancelled.'; }
  // error_description is not shown. Servers sometimes echo codes or tokens there.
  const code = /^[a-z0-9_]+$/i.test(error) ? error : 'invalid_response';
  return `Sign-in failed (${code}).`;
}

export function redactOAuthText(text: string): string {
  return text
    .replace(/[\r\n]+/g, ' ')
    .replace(/(https?:\/\/[^\s?]+)\?[^\s]*/gi, '$1?<redacted>')
    .replace(/(wss?:\/\/[^\s?]+)\?[^\s]*/gi, '$1?<redacted>')
    .replace(/\b(code|access_token|code_verifier|refresh_token|token)["']?\s*[:=]\s*["']?[^\s&"',}]+/gi, '$1=<redacted>')
    .replace(/\bBearer\s+\S+/gi, 'Bearer <redacted>')
    .replace(/\b(agt|pat)_[A-Za-z0-9]+/g, '$1_<redacted>');
}

/** Single-line label safe to put in a toast or the output channel. */
export function safeDisplayLabel(value: string): string {
  return value.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 80);
}

export interface FetchLike {
  (input: string, init: {
    method: string;
    headers: Record<string, string>;
    body: string;
    redirect: 'error';
    signal?: AbortSignal;
  }): Promise<{ status: number; text(): Promise<string> }>;
}

export async function exchangeCode(args: {
  tokenUrl: string;
  code: string;
  codeVerifier: string;
  redirectUri: string;
  fetchImpl?: FetchLike;
  signal?: AbortSignal;
}): Promise<unknown> {
  if (args.code.length === 0 || args.code.length > 512) {
    throw new OAuthProtocolError('Authorization code is missing or not usable.');
  }
  const body = tokenRequestBody({
    code: args.code,
    codeVerifier: args.codeVerifier,
    redirectUri: args.redirectUri,
  });
  const fetchImpl = args.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
  let response: { status: number; text(): Promise<string> };
  try {
    response = await fetchImpl(args.tokenUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Accept': 'application/json',
      },
      body,
      redirect: 'error',
      signal: args.signal,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new OAuthProtocolError(`Could not reach the token endpoint. ${redactOAuthText(message)}`);
  }
  const raw = await response.text();
  let json: unknown;
  try { json = JSON.parse(raw); } catch {
    throw new OAuthProtocolError(`Token endpoint returned HTTP ${response.status} without JSON.`);
  }
  if (!isRecord(json)) { throw new OAuthProtocolError('Token response was not a JSON object.'); }
  if (response.status !== 200 || (typeof json.error === 'string' && json.error)) {
    const error = typeof json.error === 'string' && json.error ? json.error : 'invalid_response';
    const description = typeof json.error_description === 'string' ? json.error_description : undefined;
    throw new OAuthProtocolError(oauthErrorMessage(error, description), error);
  }
  return json;
}

export async function finishFromCallback(args: {
  pending: MemoryPendingAuth;
  callback: CallbackResult;
  expectedState: string;
  now: number;
  fetchImpl?: FetchLike;
  signal?: AbortSignal;
}): Promise<{ scope: 'office'; office: OfficeToken } | { scope: 'memory'; memory: MemoryToken }> {
  if (!args.callback.state || !timingSafeStringEqual(args.callback.state, args.expectedState)) {
    throw new OAuthProtocolError('Sign-in response did not match this request.');
  }
  const pending = args.pending.take(args.callback.state, args.now);
  if (!pending) { throw new OAuthProtocolError('This sign-in expired or was already used.'); }
  if (args.callback.error) {
    throw new OAuthProtocolError(
      oauthErrorMessage(args.callback.error, args.callback.errorDescription),
      args.callback.error,
    );
  }
  if (!args.callback.code) { throw new OAuthProtocolError('Sign-in response did not include a code.'); }
  const json = await exchangeCode({
    tokenUrl: pending.tokenUrl,
    code: args.callback.code,
    codeVerifier: pending.codeVerifier,
    redirectUri: pending.redirectUri,
    fetchImpl: args.fetchImpl,
    signal: args.signal,
  });
  if (pending.scope === 'office') {
    return { scope: 'office', office: parseOfficeToken(json) };
  }
  return { scope: 'memory', memory: parseMemoryToken(json) };
}

export async function runOAuthSignIn(opts: {
  scope: OAuthScope;
  issuer: string;
  redirectUri: string;
  pending: MemoryPendingAuth;
  signal: AbortSignal;
  open: (authorizeUrl: string) => Promise<void>;
  /** Must arm its listener synchronously before returning the promise. */
  armWaiter: (state: string, signal: AbortSignal) => Promise<CallbackResult>;
  fetchImpl?: FetchLike;
  now?: () => number;
}): Promise<{ scope: 'office'; office: OfficeToken } | { scope: 'memory'; memory: MemoryToken }> {
  const clock = opts.now ?? Date.now;
  const started = startAuth({
    scope: opts.scope,
    issuer: opts.issuer,
    redirectUri: opts.redirectUri,
    now: clock(),
  });
  opts.pending.put(started);
  const armed = opts.armWaiter(started.state, opts.signal);
  // If open() throws, this function returns before awaiting the waiter.
  // close() then rejects that waiter; the rejection has to already be handled.
  void armed.catch(() => undefined);
  try {
    if (opts.signal.aborted) {
      throw new OAuthProtocolError('Sign-in cancelled.', 'access_denied');
    }
    await opts.open(started.authorizeUrl);
    const callback = await armed;
    return await finishFromCallback({
      pending: opts.pending,
      callback,
      expectedState: started.state,
      now: clock(),
      fetchImpl: opts.fetchImpl,
      signal: opts.signal,
    });
  } catch (err) {
    // A matching callback already took the pending. A failure before that
    // (browser didn't open, wait timed out) must not leave a reusable verifier.
    opts.pending.take(started.state, clock() + CODE_TTL_MS);
    throw err;
  }
}

// ---------------------------------------------------------------------------
// RFC 8252 loopback redirect: http://127.0.0.1:<port>/callback
// Bound to IPv4 loopback only. The authorization code is not written into
// the HTML page or the process log.
// ---------------------------------------------------------------------------

// Neutral on purpose: the token exchange has not happened yet, and this page
// is also what a server_error redirect sees. Do not claim the user is signed in.
const PAGE_RETURN = '<!DOCTYPE html><html lang="en"><meta charset="utf-8"><title>AutoDev</title><body><p>Return to AutoDev. You can close this window.</p></body></html>';
const PAGE_DENIED = '<!DOCTYPE html><html lang="en"><meta charset="utf-8"><title>AutoDev</title><body><p>Sign-in was cancelled. You can close this window.</p></body></html>';
const PAGE_NOT_FOUND = '<!DOCTYPE html><html lang="en"><meta charset="utf-8"><title>AutoDev</title><body><p>Not found.</p></body></html>';
const PAGE_USED = '<!DOCTYPE html><html lang="en"><meta charset="utf-8"><title>AutoDev</title><body><p>This sign-in link was already used.</p></body></html>';

export interface LoopbackHandle {
  redirectUri: string;
  port: number;
  /** Ignore /callback requests whose state is not this sign-in's. */
  expect(state: string): void;
  /** Resolves with the first matching GET /callback. Arms synchronously. */
  wait(signal?: AbortSignal): Promise<CallbackResult>;
  close(): Promise<void>;
}

/** True when an inbound loopback request is for this listener and no other host. */
export function loopbackRequestTargetsListener(args: {
  hostHeader: string | undefined;
  rawUrl: string;
  boundPort: number;
}): boolean {
  const { hostHeader, rawUrl, boundPort } = args;
  if (!Number.isInteger(boundPort) || boundPort < 1 || boundPort > 65535) { return false; }
  const exactHost = `127.0.0.1:${boundPort}`;
  // Port 80 may be omitted on the Host header (RFC 9112).
  const hostOk = hostHeader === exactHost || (boundPort === 80 && hostHeader === '127.0.0.1');
  if (!hostOk) { return false; }
  let parsed: URL;
  try { parsed = new URL(rawUrl, `http://127.0.0.1:${boundPort}`); } catch { return false; }
  if (parsed.username || parsed.password || parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1') {
    return false;
  }
  const port = parsed.port === '' ? 80 : Number(parsed.port);
  return port === boundPort;
}

function sendLoopback(res: http.ServerResponse, status: number, html: string): void {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(html);
}

export function listenForLoopbackCallback(): Promise<LoopbackHandle> {
  return new Promise((resolve, reject) => {
    let result: CallbackResult | undefined;
    let resolveWait: ((value: CallbackResult) => void) | undefined;
    let rejectWait: ((err: Error) => void) | undefined;
    let expectedState: string | undefined;
    let used = false;
    let closed = false;
    let settled = false;
    let boundPort = 0;

    const failWait = (err: Error): void => {
      if (settled) { return; }
      settled = true;
      const rejectCurrent = rejectWait;
      resolveWait = undefined;
      rejectWait = undefined;
      rejectCurrent?.(err);
    };

    const server = http.createServer((req, res) => {
      const hostHeader = typeof req.headers.host === 'string' ? req.headers.host : undefined;
      const rawUrl = req.url ?? '/';
      if (!loopbackRequestTargetsListener({ hostHeader, rawUrl, boundPort })) {
        sendLoopback(res, 400, PAGE_NOT_FOUND);
        return;
      }
      const parsed = new URL(rawUrl, `http://127.0.0.1:${boundPort}`);
      if (req.method !== 'GET' || parsed.pathname !== '/callback') {
        sendLoopback(res, 404, PAGE_NOT_FOUND);
        return;
      }
      // Nothing is accepted until the sign-in tells us which state it minted.
      if (!expectedState) {
        sendLoopback(res, 404, PAGE_NOT_FOUND);
        return;
      }
      if (used) {
        sendLoopback(res, 404, PAGE_USED);
        return;
      }
      const callback = parseOAuthCallback(parsed.search);
      if (!callback.state || !timingSafeStringEqual(callback.state, expectedState)) {
        sendLoopback(res, 400, PAGE_NOT_FOUND);
        return;
      }
      used = true;
      result = callback;
      sendLoopback(res, 200, callback.error === 'access_denied' ? PAGE_DENIED : PAGE_RETURN);
      if (!settled) {
        settled = true;
        const resolveCurrent = resolveWait;
        resolveWait = undefined;
        rejectWait = undefined;
        resolveCurrent?.(callback);
      }
    });

    const handle: LoopbackHandle = {
      redirectUri: '',
      port: 0,
      expect(state: string): void { expectedState = state; },
      wait(signal?: AbortSignal): Promise<CallbackResult> {
        if (signal?.aborted) {
          return Promise.reject(Object.assign(new Error('Sign-in cancelled.'), { name: 'AbortError' }));
        }
        if (result) { return Promise.resolve(result); }
        if (closed) {
          return Promise.reject(Object.assign(new Error('Sign-in cancelled.'), { name: 'AbortError' }));
        }
        return new Promise((resWait, rejWait) => {
          resolveWait = resWait;
          rejectWait = rejWait;
          const onAbort = (): void => {
            failWait(Object.assign(new Error('Sign-in cancelled.'), { name: 'AbortError' }));
            void handle.close();
          };
          signal?.addEventListener('abort', onAbort, { once: true });
        });
      },
      close(): Promise<void> {
        if (closed) { return Promise.resolve(); }
        closed = true;
        if (!result) {
          failWait(Object.assign(new Error('Sign-in cancelled.'), { name: 'AbortError' }));
        }
        return new Promise((resClose) => {
          server.close(() => resClose());
        });
      },
    };

    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('Loopback listener did not bind a TCP port.'));
        return;
      }
      boundPort = address.port;
      handle.port = address.port;
      handle.redirectUri = `http://127.0.0.1:${address.port}/callback`;
      resolve(handle);
    });
  });
}
