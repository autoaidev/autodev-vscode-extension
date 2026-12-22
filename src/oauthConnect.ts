import * as vscode from 'vscode';
import {
  CallbackResult,
  chooseRedirect,
  finishFromCallback,
  isAllowedRedirectUri,
  isTrustedTokenEndpoint,
  issuerOrigin,
  listenForLoopbackCallback,
  MemoryPendingAuth,
  MemoryToken,
  OfficeToken,
  OAUTH_CLIENT_ID as oauthClientId,
  OAuthProtocolError,
  OAuthScope,
  PendingAuth,
  PENDING_TTL_MS as pendingTtlMs,
  redactOAuthText,
  runOAuthSignIn,
  safeDisplayLabel,
  WEB_CONNECT_UNSUPPORTED,
  type LoopbackHandle,
  type RedirectChoice,
} from './oauthClient';
import { applyMemoryConnection, applyOfficeConnection } from './oauthWorkspace';
import { emitSignIn, targetOfMode, type SignInMode } from './signInEvents';

export {
  applyMemoryConnection,
  applyOfficeConnection,
  clearCurrentOfficeSecret,
  clearMemoryOAuthSecret,
  disconnectOffice,
  disconnectSyntheticMem,
  injectMemoryTokenFromSecret,
  injectOfficeTokenFromSecret,
  injectStoredTokens,
  protectCredentialCopies,
} from './oauthWorkspace';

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
  /** Card mode that started it, so a retry after a reload repeats the same flow. */
  mode?: SignInMode;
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
let activeMode: SignInMode | undefined;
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
  mode: SignInMode,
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
      mode,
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

async function reportConnected(
  next: OAuthDeps,
  result: { scope: 'office'; office: OfficeToken } | { scope: 'memory'; memory: MemoryToken },
  root: string,
  issuer: string,
  context: vscode.ExtensionContext,
  mode: SignInMode,
): Promise<void> {
  if (result.scope === 'office') {
    const applied = await applyOfficeConnection(context, root, result.office, issuer);
    const label = safeDisplayLabel(applied.label) || 'office';
    const slug = safeDisplayLabel(applied.slug) || 'office';
    emitSignIn(mode, 'connected', `Connected to ${label}.`);
    next.onConnected();
    next.log(`Connected to office (endpoint: ${slug})`);
    vscode.window.showInformationMessage(`AutoDev: Connected to office ${label}`);
    return;
  }
  const applied = await applyMemoryConnection(context, root, result.memory, issuer);
  emitSignIn(mode, 'connected', `Connected as ${applied.label}.`);
  next.onConnected();
  next.log('Connected to SyntheticMem');
  vscode.window.showInformationMessage(`AutoDev: SyntheticMem connected — ${applied.label}`);
}

/**
 * Cancel the browser sign-in that is waiting, if any (the card's Cancel link).
 * Same as the notification's Cancel button. Returns false when none is running.
 */
export function cancelOAuthSignIn(): boolean {
  if (!activeAbort || activeAbort.signal.aborted) { return false; }
  activeAbort.abort();
  return true;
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
  mode: SignInMode = scope === 'memory' ? 'memory' : 'office',
): Promise<void> {
  deps = next;
  extensionContext = context;
  const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (!root) {
    emitSignIn(mode, 'failed', 'Open a folder first.');
    vscode.window.showWarningMessage('AutoDev: Open a workspace folder before connecting.');
    return;
  }
  const choice = chooseRedirect({
    uriScheme: vscode.env.uriScheme,
    remoteName: vscode.env.remoteName,
    uiKind: vscode.env.uiKind === vscode.UIKind.Web ? 'web' : 'desktop',
  });
  if (choice.kind === 'unsupported') {
    emitSignIn(mode, 'failed', 'Browser sign-in does not work in the web editor. Paste an invite link instead.');
    await explainWebConnectUnsupported();
    return;
  }
  const generation = ++signInGeneration;
  const previousAbort = activeAbort;
  const previousLoop = activeLoopback;
  const previousMode = activeMode;
  const abort = new AbortController();
  activeAbort = abort;
  activeMode = mode;
  activeLoopback = undefined;
  signInInFlight = true;
  if (previousAbort && !previousAbort.signal.aborted && previousMode && targetOfMode(previousMode) !== targetOfMode(mode)) {
    // The superseded flow returns without a report; tell its card here.
    emitSignIn(previousMode, 'cancelled', 'Cancelled because another sign-in started.');
  }
  previousAbort?.abort();
  const stillCurrent = (): boolean => generation === signInGeneration;

  const title = scope === 'office' ? 'AutoDev: Sign in to Pixel Office…' : 'AutoDev: Sign in to SyntheticMem…';
  emitSignIn(mode, 'pending');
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
              await persistPending(context, remembering.last, root, generation, mode);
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
        await reportConnected(next, result, root, origin, context, mode);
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
      emitSignIn(mode, 'cancelled', 'Sign-in cancelled.');
      next.log('OAuth sign-in cancelled');
      vscode.window.showInformationMessage('AutoDev: Sign-in cancelled.');
    } else {
      emitSignIn(mode, 'failed', message);
      next.log(`OAuth sign-in failed: ${message}`);
      vscode.window.showErrorMessage(`AutoDev: ${message}`);
    }
  } finally {
    if (loopback) { await loopback.close(); }
    if (activeLoopback === loopback) { activeLoopback = undefined; }
    if (activeAbort === abort) { activeAbort = undefined; activeMode = undefined; }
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
  const mode: SignInMode = isSignInMode(stored.mode) ? stored.mode : (stored.scope === 'memory' ? 'memory' : 'office');
  if (expired || !trusted || !rootOk) {
    if (generation !== signInGeneration) { return; }
    await clearPersisted(context, generation);
    if (generation !== signInGeneration) { return; }
    if (expired) {
      emitSignIn(mode, 'failed', 'Sign-in expired. Try again.');
      vscode.window.showWarningMessage('AutoDev: Sign-in expired. Try again.');
    } else if (!rootOk) {
      vscode.window.showWarningMessage('AutoDev: Open the workspace this sign-in started in, then try again.');
    } else {
      emitSignIn(mode, 'failed', 'Saved sign-in was not usable. Try again.');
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
    await reportConnected(next, result, stored.workspaceRoot, new URL(stored.tokenUrl).origin, context, mode);
  } catch (err) {
    if (generation !== signInGeneration || signInInFlight) { return; }
    await clearPersisted(context, generation);
    const message = err instanceof Error ? redactOAuthText(err.message) : 'Sign-in failed.';
    if (err instanceof OAuthProtocolError && err.oauthError === 'access_denied') {
      emitSignIn(mode, 'cancelled', 'Sign-in cancelled.');
      vscode.window.showInformationMessage('AutoDev: Sign-in cancelled.');
      return;
    }
    emitSignIn(mode, 'failed', message);
    next.log(`OAuth sign-in failed: ${message}`);
    vscode.window.showErrorMessage(`AutoDev: ${message}`);
  }
}

function isSignInMode(value: unknown): value is SignInMode {
  return value === 'office' || value === 'office-custom' || value === 'memory' || value === 'paste';
}
