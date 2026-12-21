import * as vscode from 'vscode';
import { applyWsUrl } from 'autodev-cli/connect';
import { ConfigManager } from 'autodev-cli/configManager';
import { remoteCatalogEntry, remoteServerSpec } from 'autodev-cli/core/mcpCatalog';
import { loadProjectUserMcp, removeProjectUserMcp, saveProjectUserMcp } from 'autodev-cli/core/projectMcp';
import { ensureGitExclude, gitExcludeFile, gitIgnoreModeOf } from 'autodev-cli/core/projectGitignore';
import { ensureAttachedIgnore, isAttachedRoot } from 'autodev-cli/core/attachedFolder';
import { loadSettingsForRoot } from 'autodev-cli/core/settingsLoader';
import { applyAllSkills, applyMcpSkills } from 'autodev-cli/protocolSections';
import { clearOfficeMcpOptOut } from './settingsIntent';
import { loadSettings } from './settings';
import {
  CallbackResult,
  CREDENTIAL_IGNORE_ENTRIES,
  chmodCredentialFiles,
  chooseRedirect,
  ensureCredentialGitignore,
  finishFromCallback,
  isAllowedRedirectUri,
  isTrustedTokenEndpoint,
  issuerOrigin,
  listenForLoopbackCallback,
  MEMORY_SECRET_KEY,
  MemoryPendingAuth,
  MemoryToken,
  OFFICE_SLUG_STATE_KEY,
  OfficeToken,
  OAUTH_CLIENT_ID as oauthClientId,
  officeConnectUrl,
  officeSecretKey,
  OAuthProtocolError,
  OAuthScope,
  parseStoredMemoryToken,
  parseStoredOfficeToken,
  PendingAuth,
  PENDING_TTL_MS as pendingTtlMs,
  redactOAuthText,
  resolveMemoryMcpUrl,
  revokeAccessToken,
  runOAuthSignIn,
  safeDisplayLabel,
  serializeMemorySecret,
  serializeOfficeSecret,
  SYNTHETICMEM_ISSUER,
  WEB_CONNECT_UNSUPPORTED,
  type LoopbackHandle,
  type RedirectChoice,
} from './oauthClient';

// One in-flight browser sign-in. The vscode:// URI handler delivers the
// redirect; loopback delivers itself. A second sign-in cancels the first.

const PENDING_STATE_KEY = 'autodev.oauth.pending';
const PENDING_SECRET_KEY = 'autodev.oauth.verifier';

interface PersistedPending {
  state: string;
  redirectUri: string;
  clientId: string;
  scope: OAuthScope;
  tokenUrl: string;
  createdAt: number;
  workspaceRoot: string;
}

interface Waiter {
  state: string;
  resolve: (callback: CallbackResult) => void;
  reject: (err: Error) => void;
}

export interface OAuthDeps {
  log: (msg: string) => void;
  onConnected: () => void;
}

let waiter: Waiter | undefined;
let deps: OAuthDeps | undefined;
let extensionContext: vscode.ExtensionContext | undefined;
let signInGeneration = 0;
let signInInFlight = false;
let activeLoopback: LoopbackHandle | undefined;
let activeAbort: AbortController | undefined;
let persistChain: Promise<void> = Promise.resolve();

function enqueuePersist(work: () => Promise<void>): Promise<void> {
  const run = persistChain.then(work, work);
  persistChain = run.then(() => undefined, () => undefined);
  return run;
}

/** Remembers the last `put` so the VS Code layer can persist the verifier. */
class RememberingPending extends MemoryPendingAuth {
  last: PendingAuth | undefined;
  override put(pending: PendingAuth): void {
    super.put(pending);
    this.last = pending;
  }
}

export function registerOAuthUriHandler(
  context: vscode.ExtensionContext,
  next: OAuthDeps,
): vscode.Disposable {
  extensionContext = context;
  deps = next;
  return vscode.window.registerUriHandler({
    handleUri(uri: vscode.Uri): void {
      if (uri.path !== '/connect' && uri.path !== '/connect/') { return; }
      deliverOAuthCallback(callbackFromQuery(uri.query));
    },
  });
}

function callbackFromQuery(query: string): CallbackResult {
  const params = new URLSearchParams(query.startsWith('?') ? query.slice(1) : query);
  return {
    code: params.get('code') || undefined,
    state: params.get('state') || undefined,
    error: params.get('error') || undefined,
    errorDescription: params.get('error_description') || undefined,
  };
}

export function deliverOAuthCallback(callback: CallbackResult): void {
  if (waiter && callback.state === waiter.state) {
    const current = waiter;
    waiter = undefined;
    current.resolve(callback);
    return;
  }
  if (!waiter && callback.state && !signInInFlight) {
    void resumePersistedSignIn(callback);
  }
}

function armWaiter(state: string, signal: AbortSignal): Promise<CallbackResult> {
  if (waiter) {
    waiter.reject(new OAuthProtocolError('Sign-in cancelled because a new one started.', 'access_denied'));
    waiter = undefined;
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (waiter?.state === state) { waiter = undefined; }
      reject(new OAuthProtocolError('Sign-in timed out.'));
    }, pendingTtlMs);
    const onAbort = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      if (waiter?.state === state) { waiter = undefined; }
      reject(new OAuthProtocolError('Sign-in cancelled.', 'access_denied'));
    };
    waiter = {
      state,
      resolve: (callback) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        resolve(callback);
      },
      reject: (err) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort);
  });
}

async function persistPending(
  context: vscode.ExtensionContext,
  pending: PendingAuth,
  workspaceRoot: string,
  generation: number,
): Promise<void> {
  await enqueuePersist(async () => {
    if (generation !== signInGeneration) { return; }
    const stored: PersistedPending = {
      state: pending.state,
      redirectUri: pending.redirectUri,
      clientId: pending.clientId,
      scope: pending.scope,
      tokenUrl: pending.tokenUrl,
      createdAt: pending.createdAt,
      workspaceRoot,
    };
    await context.globalState.update(PENDING_STATE_KEY, stored);
    if (generation !== signInGeneration) { return; }
    await context.secrets.store(PENDING_SECRET_KEY, JSON.stringify({
      state: pending.state,
      codeVerifier: pending.codeVerifier,
    }));
  });
}

async function clearPersisted(context: vscode.ExtensionContext, generation: number): Promise<void> {
  await enqueuePersist(async () => {
    if (generation !== signInGeneration) { return; }
    await context.globalState.update(PENDING_STATE_KEY, undefined);
    try { await context.secrets.delete(PENDING_SECRET_KEY); } catch { /* already gone */ }
  });
}

/**
 * Git-ignore and mode 0600 every file that holds a token copy.
 * SecretStorage is the source of truth; these files exist only because the
 * CLI loop and MCP clients read them. Office keys are not revoked.
 */
export function protectCredentialCopies(root: string): void {
  try {
    const settings = loadSettingsForRoot(root) as { gitIgnoreMode?: unknown };
    const mode = gitIgnoreModeOf(settings.gitIgnoreMode);
    if (isAttachedRoot(root)) {
      // Attached folders keep secrets under .autodev/ and do not edit .gitignore.
      ensureAttachedIgnore(root, mode);
    } else if (mode === 'exclude' && gitExcludeFile(root)) {
      ensureGitExclude(root, [...CREDENTIAL_IGNORE_ENTRIES]);
    } else {
      // 'gitignore', 'off', or a folder that is not a git repo. 'off' would
      // otherwise leave the token in a file git can commit. The owner decision
      // requires these paths to be git-ignored. Only the credential paths are
      // added — not the CLI's full ignore list.
      ensureCredentialGitignore(root);
    }
  } catch {
    try { ensureCredentialGitignore(root); } catch { /* ignore file unwritable */ }
  }
  chmodCredentialFiles(root);
}

function bearerFromEntry(entry: unknown): string {
  if (!entry || typeof entry !== 'object') { return ''; }
  const headers = (entry as { headers?: unknown }).headers;
  if (!headers || typeof headers !== 'object') { return ''; }
  const record = headers as Record<string, unknown>;
  const raw = record.Authorization ?? record.authorization;
  if (typeof raw !== 'string') { return ''; }
  const match = /^Bearer\s+(\S+)$/i.exec(raw.trim());
  return match ? match[1] : '';
}

function urlFromEntry(entry: unknown): string | undefined {
  if (!entry || typeof entry !== 'object') { return undefined; }
  const url = (entry as { url?: unknown }).url;
  return typeof url === 'string' && url.length > 0 ? url : undefined;
}

function issuerFromMcpUrl(mcpUrl: string | undefined): string | undefined {
  if (!mcpUrl) { return undefined; }
  try { return issuerOrigin(mcpUrl); } catch { return undefined; }
}

function writeMemoryEntry(root: string, accessToken: string, mcpUrl: string): void {
  const entry = remoteCatalogEntry('syntheticmem');
  if (!entry) { throw new OAuthProtocolError('SyntheticMem is not available in this AutoDev build.'); }
  const server = remoteServerSpec(entry, accessToken);
  server.url = mcpUrl;
  server._meta = { ...(server._meta || {}), catalogId: entry.id };
  const user = loadProjectUserMcp(root);
  user[entry.id] = server;
  saveProjectUserMcp(root, user);
  try { applyAllSkills(root); applyMcpSkills(root, loadSettings()); } catch { /* same as the paste-key path */ }
}

/** Write the office token into SecretStorage, then the git-ignored 0600 file the CLI loop reads. */
export async function applyOfficeConnection(
  context: vscode.ExtensionContext,
  root: string,
  token: OfficeToken,
  issuer: string,
): Promise<{ slug: string; label: string }> {
  const connectUrl = officeConnectUrl(token);
  // Secret first. The file written below is a copy the CLI loop has to read.
  // This key is the agent's own key — never send it to /oauth/revoke.
  await context.secrets.store(
    officeSecretKey(token.office.slug),
    serializeOfficeSecret(token, issuer, connectUrl),
  );
  await context.globalState.update(OFFICE_SLUG_STATE_KEY, token.office.slug);
  applyWsUrl(root, connectUrl, { reenableOfficeMcp: true });
  if (clearOfficeMcpOptOut(root)) {
    ConfigManager.syncProjectMcpServers(root);
  }
  protectCredentialCopies(root);
  return {
    slug: token.office.slug,
    label: token.office.name || token.office.slug,
  };
}

/** Write the memory token into SecretStorage, then the git-ignored 0600 MCP entry. */
export async function applyMemoryConnection(
  context: vscode.ExtensionContext,
  root: string,
  token: MemoryToken,
  issuer: string,
): Promise<{ label: string }> {
  const mcpUrl = resolveMemoryMcpUrl(token, issuer);
  await context.secrets.store(MEMORY_SECRET_KEY, serializeMemorySecret(token, issuer));
  writeMemoryEntry(root, token.access_token, mcpUrl);
  ConfigManager.syncProjectMcpServers(root);
  protectCredentialCopies(root);
  const label = safeDisplayLabel(token.agent.name || token.agent.id || 'SyntheticMem') || 'SyntheticMem';
  return { label };
}

/**
 * Project the office secret onto the settings file the task loop reads.
 * No-op when this workspace has no OAuth office token. Does not revoke.
 */
export async function injectOfficeTokenFromSecret(context: vscode.ExtensionContext, root: string): Promise<void> {
  if (!root) { return; }
  const slug = context.globalState.get<string>(OFFICE_SLUG_STATE_KEY);
  if (!slug) { return; }
  let raw: string | undefined;
  try { raw = await context.secrets.get(officeSecretKey(slug)); } catch { return; }
  const stored = parseStoredOfficeToken(raw);
  if (!stored) { return; }
  const settings = loadSettingsForRoot(root);
  const same = settings.serverApiKey === stored.accessToken && settings.wsUrl === stored.connectUrl;
  if (!same) {
    applyWsUrl(root, stored.connectUrl, { reenableOfficeMcp: true });
    if (clearOfficeMcpOptOut(root)) { ConfigManager.syncProjectMcpServers(root); }
  }
  protectCredentialCopies(root);
}

/**
 * Project the SyntheticMem secret onto the MCP entry before a sync.
 * Returns true when the file copy was rewritten.
 */
export async function injectMemoryTokenFromSecret(context: vscode.ExtensionContext, root: string): Promise<boolean> {
  if (!root) { return false; }
  let raw: string | undefined;
  try { raw = await context.secrets.get(MEMORY_SECRET_KEY); } catch { return false; }
  const stored = parseStoredMemoryToken(raw);
  if (!stored) { return false; }
  const entry = remoteCatalogEntry('syntheticmem');
  if (!entry) { return false; }
  const current = loadProjectUserMcp(root)[entry.id];
  const same = bearerFromEntry(current) === stored.accessToken && urlFromEntry(current) === stored.mcpUrl;
  if (!same) { writeMemoryEntry(root, stored.accessToken, stored.mcpUrl); }
  protectCredentialCopies(root);
  return !same;
}

/** Read both secrets and refresh the file copies the CLI and MCP clients read. */
export async function injectStoredTokens(context: vscode.ExtensionContext, root: string): Promise<void> {
  await injectOfficeTokenFromSecret(context, root);
  const memoryChanged = await injectMemoryTokenFromSecret(context, root);
  if (memoryChanged) {
    try { ConfigManager.syncProjectMcpServers(root); } catch { /* the sync caller reports this */ }
    protectCredentialCopies(root);
  }
}

/** Drop the OAuth office secret without revoking it. A pasted invite replaces that copy. */
export async function clearCurrentOfficeSecret(context: vscode.ExtensionContext): Promise<void> {
  const slug = context.globalState.get<string>(OFFICE_SLUG_STATE_KEY);
  if (slug) {
    try { await context.secrets.delete(officeSecretKey(slug)); } catch { /* already gone */ }
  }
  await context.globalState.update(OFFICE_SLUG_STATE_KEY, undefined);
}

/** Drop the OAuth SyntheticMem secret. Does not revoke and does not edit MCP config. */
export async function clearMemoryOAuthSecret(context: vscode.ExtensionContext): Promise<void> {
  try { await context.secrets.delete(MEMORY_SECRET_KEY); } catch { /* already gone */ }
}

/**
 * Remove SyntheticMem. Revoke the key at {issuer}/oauth/revoke first
 * (OAuth-minted issuer when we have one, otherwise the MCP URL's origin).
 * Office agent keys are never revoked.
 */
export async function disconnectSyntheticMem(
  context: vscode.ExtensionContext,
  root: string,
): Promise<{ revoked: boolean; warning?: string }> {
  let raw: string | undefined;
  try { raw = await context.secrets.get(MEMORY_SECRET_KEY); } catch { raw = undefined; }
  const stored = parseStoredMemoryToken(raw);
  const entry = remoteCatalogEntry('syntheticmem');
  const current = entry ? loadProjectUserMcp(root)[entry.id] : undefined;
  const token = stored?.accessToken || bearerFromEntry(current);
  const issuer = stored?.issuer || issuerFromMcpUrl(urlFromEntry(current)) || SYNTHETICMEM_ISSUER;
  let warning: string | undefined;
  let revoked = false;
  if (token) {
    try {
      await revokeAccessToken({ issuer, token });
      revoked = true;
    } catch (err) {
      warning = err instanceof Error ? redactOAuthText(err.message) : 'Could not revoke the SyntheticMem key.';
    }
  }
  await clearMemoryOAuthSecret(context);
  if (entry) { removeProjectUserMcp(root, entry.id); }
  protectCredentialCopies(root);
  return { revoked, warning };
}

async function reportConnected(
  next: OAuthDeps,
  result: { scope: 'office'; office: OfficeToken } | { scope: 'memory'; memory: MemoryToken },
  root: string,
  issuer: string,
  context: vscode.ExtensionContext,
): Promise<void> {
  if (result.scope === 'office') {
    const applied = await applyOfficeConnection(context, root, result.office, issuer);
    const label = safeDisplayLabel(applied.label) || 'office';
    const slug = safeDisplayLabel(applied.slug) || 'office';
    next.onConnected();
    next.log(`Connected to office (endpoint: ${slug})`);
    vscode.window.showInformationMessage(`AutoDev: Connected to office ${label}`);
    return;
  }
  const applied = await applyMemoryConnection(context, root, result.memory, issuer);
  next.onConnected();
  next.log('Connected to SyntheticMem');
  vscode.window.showInformationMessage(`AutoDev: SyntheticMem connected — ${applied.label}`);
}

/** Browser editors cannot finish a vscode:// redirect. Offer paste-a-URL instead. */
async function explainWebConnectUnsupported(): Promise<void> {
  const paste = 'Paste a URL';
  const picked = await vscode.window.showWarningMessage(`AutoDev: ${WEB_CONNECT_UNSUPPORTED}`, paste);
  if (picked === paste) {
    await vscode.commands.executeCommand('autodev.connectOffice', 'paste');
  }
}

function withSignInDeadline(inner: Promise<CallbackResult>): Promise<CallbackResult> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new OAuthProtocolError('Sign-in timed out.'));
    }, pendingTtlMs);
    inner.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (err: unknown) => { clearTimeout(timer); reject(err); },
    );
  });
}

async function redirectUriForChoice(choice: RedirectChoice, loopback: LoopbackHandle | undefined): Promise<string> {
  if (choice.kind === 'ide') { return choice.redirectUri; }
  if (!loopback) { throw new OAuthProtocolError('Sign-in could not listen on 127.0.0.1.'); }
  if (!vscode.env.remoteName) { return loopback.redirectUri; }
  let external: vscode.Uri;
  try {
    external = await vscode.env.asExternalUri(vscode.Uri.parse(loopback.redirectUri));
  } catch {
    throw new OAuthProtocolError('This editor cannot return the browser to AutoDev. Paste a connection URL instead.');
  }
  const raw = external.toString(true);
  const candidate = isAllowedRedirectUri(raw) ? raw : raw.replace(/\/$/, '');
  if (!isAllowedRedirectUri(candidate)) {
    throw new OAuthProtocolError('This editor cannot return the browser to AutoDev. Paste a connection URL instead.');
  }
  return candidate;
}

/**
 * Browser sign-in. `issuer` is an origin (https://app.pixeloffice.org or
 * https://syntheticmem.com, or a self-hosted office the user typed).
 */
export async function startOAuthSignIn(
  context: vscode.ExtensionContext,
  scope: OAuthScope,
  issuer: string,
  next: OAuthDeps,
): Promise<void> {
  deps = next;
  extensionContext = context;
  const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (!root) {
    vscode.window.showWarningMessage('AutoDev: Open a workspace folder before connecting.');
    return;
  }
  const choice = chooseRedirect({
    uriScheme: vscode.env.uriScheme,
    remoteName: vscode.env.remoteName,
    uiKind: vscode.env.uiKind === vscode.UIKind.Web ? 'web' : 'desktop',
  });
  if (choice.kind === 'unsupported') {
    await explainWebConnectUnsupported();
    return;
  }
  const generation = ++signInGeneration;
  const previousAbort = activeAbort;
  const previousLoop = activeLoopback;
  const abort = new AbortController();
  activeAbort = abort;
  activeLoopback = undefined;
  signInInFlight = true;
  previousAbort?.abort();
  const stillCurrent = (): boolean => generation === signInGeneration;

  const title = scope === 'office' ? 'AutoDev: Sign in to Pixel Office…' : 'AutoDev: Sign in to SyntheticMem…';
  let loopback: LoopbackHandle | undefined;
  const remembering = new RememberingPending();
  try {
    if (previousLoop) { await previousLoop.close(); }
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title, cancellable: true },
      async (_progress, cancellation) => {
        cancellation.onCancellationRequested(() => abort.abort());
        if (!stillCurrent() || abort.signal.aborted) {
          throw new OAuthProtocolError('Sign-in cancelled.', 'access_denied');
        }
        if (choice.kind === 'loopback') {
          loopback = await listenForLoopbackCallback();
          if (!stillCurrent()) {
            throw new OAuthProtocolError('Sign-in cancelled.', 'access_denied');
          }
          activeLoopback = loopback;
        }
        const redirectUri = await redirectUriForChoice(choice, loopback);
        const origin = issuerOrigin(issuer);
        next.log(`OAuth sign-in started (scope=${scope}, redirect=${choice.kind}, issuer=${origin})`);
        const result = await runOAuthSignIn({
          scope,
          issuer: origin,
          redirectUri,
          pending: remembering,
          signal: abort.signal,
          armWaiter: (state, signal) => {
            if (!stillCurrent()) {
              return Promise.reject(new OAuthProtocolError('Sign-in cancelled.', 'access_denied'));
            }
            if (loopback) {
              loopback.expect(state);
              return withSignInDeadline(loopback.wait(signal));
            }
            return armWaiter(state, signal);
          },
          open: async (authorizeUrl) => {
            if (!stillCurrent() || abort.signal.aborted) {
              throw new OAuthProtocolError('Sign-in cancelled.', 'access_denied');
            }
            const state = new URL(authorizeUrl).searchParams.get('state') ?? '';
            if (remembering.last && remembering.last.state === state) {
              await persistPending(context, remembering.last, root, generation);
            }
            if (!stillCurrent() || abort.signal.aborted) {
              throw new OAuthProtocolError('Sign-in cancelled.', 'access_denied');
            }
            const opened = await vscode.env.openExternal(vscode.Uri.parse(authorizeUrl));
            if (!opened) { throw new OAuthProtocolError('Could not open the browser for sign-in.'); }
          },
        });
        if (!stillCurrent()) { return; }
        await clearPersisted(context, generation);
        if (!stillCurrent()) { return; }
        await reportConnected(next, result, root, origin, context);
      },
    );
  } catch (err) {
    if (!stillCurrent()) { return; }
    await clearPersisted(context, generation).catch(() => undefined);
    if (!stillCurrent()) { return; }
    const cancelled = (err instanceof OAuthProtocolError && err.oauthError === 'access_denied')
      || abort.signal.aborted;
    const message = err instanceof Error ? redactOAuthText(err.message) : 'Sign-in failed.';
    if (cancelled) {
      next.log('OAuth sign-in cancelled');
      vscode.window.showInformationMessage('AutoDev: Sign-in cancelled.');
    } else {
      next.log(`OAuth sign-in failed: ${message}`);
      vscode.window.showErrorMessage(`AutoDev: ${message}`);
    }
  } finally {
    if (loopback) { await loopback.close(); }
    if (activeLoopback === loopback) { activeLoopback = undefined; }
    if (activeAbort === abort) { activeAbort = undefined; }
    if (stillCurrent()) { signInInFlight = false; }
  }
}

/** Finish a redirect that arrived after the window reloaded (URI handler only). */
async function resumePersistedSignIn(callback: CallbackResult): Promise<void> {
  const context = extensionContext;
  const next = deps;
  if (!context || !next || !callback.state || signInInFlight) { return; }
  const generation = signInGeneration;
  const stored = context.globalState.get<PersistedPending>(PENDING_STATE_KEY);
  if (!stored || stored.state !== callback.state) { return; }
  if (generation !== signInGeneration || signInInFlight) { return; }
  const expired = Date.now() - stored.createdAt >= pendingTtlMs;
  const scopeOk = stored.scope === 'office' || stored.scope === 'memory';
  const trusted = stored.clientId === oauthClientId
    && scopeOk
    && isAllowedRedirectUri(stored.redirectUri)
    && isTrustedTokenEndpoint(stored.tokenUrl);
  const roots = (vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri.fsPath);
  const rootOk = roots.includes(stored.workspaceRoot);
  if (expired || !trusted || !rootOk) {
    if (generation !== signInGeneration) { return; }
    await clearPersisted(context, generation);
    if (generation !== signInGeneration) { return; }
    if (expired) {
      vscode.window.showWarningMessage('AutoDev: Sign-in expired. Try again.');
    } else if (!rootOk) {
      vscode.window.showWarningMessage('AutoDev: Open the workspace this sign-in started in, then try again.');
    } else {
      vscode.window.showWarningMessage('AutoDev: Saved sign-in was not usable. Try again.');
    }
    return;
  }
  let secret: { state?: string; codeVerifier?: string } | undefined;
  try {
    const raw = await context.secrets.get(PENDING_SECRET_KEY);
    secret = raw ? JSON.parse(raw) as { state?: string; codeVerifier?: string } : undefined;
  } catch {
    secret = undefined;
  }
  if (generation !== signInGeneration || signInInFlight) { return; }
  if (!secret?.codeVerifier || secret.state !== stored.state) { return; }
  const pending = new MemoryPendingAuth();
  pending.put({
    state: stored.state,
    codeVerifier: secret.codeVerifier,
    redirectUri: stored.redirectUri,
    clientId: stored.clientId,
    scope: stored.scope,
    tokenUrl: stored.tokenUrl,
    createdAt: stored.createdAt,
  });
  try {
    const result = await finishFromCallback({
      pending,
      callback,
      expectedState: stored.state,
      now: Date.now(),
    });
    if (generation !== signInGeneration || signInInFlight) { return; }
    await clearPersisted(context, generation);
    await reportConnected(next, result, stored.workspaceRoot, new URL(stored.tokenUrl).origin, context);
  } catch (err) {
    if (generation !== signInGeneration || signInInFlight) { return; }
    await clearPersisted(context, generation);
    const message = err instanceof Error ? redactOAuthText(err.message) : 'Sign-in failed.';
    if (err instanceof OAuthProtocolError && err.oauthError === 'access_denied') {
      vscode.window.showInformationMessage('AutoDev: Sign-in cancelled.');
      return;
    }
    next.log(`OAuth sign-in failed: ${message}`);
    vscode.window.showErrorMessage(`AutoDev: ${message}`);
  }
}
