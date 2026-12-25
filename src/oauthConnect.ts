import { createHash } from 'node:crypto';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import * as vscode from 'vscode';
import {
  ALREADY_CONNECTED_MESSAGE as alreadyConnectedMessage,
  CALLBACK_PENDING_MAX_AGE_MS as callbackPendingMaxAgeMs,
  exchangeClaimedAuthorization,
  joinPendingRecord,
  OAuthCallbackFailed,
  type PendingAuthorization,
  PendingCallbackSession,
  serializePendingMeta,
  serializePendingSecret,
  vetoStoredPending,
  withExclusiveLock,
  type DispatchOutcome,
  type TokenExchangeResult,
} from './oauthCallbackGuard';
import {
  CallbackResult,
  chooseRedirect,
  isAllowedRedirectUri,
  issuerOrigin,
  listenForLoopbackCallback,
  MemoryPendingAuth,
  MemoryToken,
  OfficeToken,
  OAuthProtocolError,
  OAuthScope,
  PENDING_TTL_MS as pendingTtlMs,
  redactOAuthText,
  runOAuthSignIn,
  safeDisplayLabel,
  startAuth,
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
//
// An IDE redirect is exchanged once. The completion page opens the callback
// and also offers "Open again", and a second presentation of the same
// authorization code revokes the key (RFC 6749 §4.1.2). Pending state is
// forgotten before the token request; a repeat is an info message.

const PENDING_STATE_KEY = 'autodev.oauth.pending';
const PENDING_SECRET_KEY = 'autodev.oauth.verifier';
/**
 * Per-user directory shared by every window of this profile. globalState and
 * SecretStorage are cached per extension host, so a delete in one window is
 * not visible in another right away; the claim marker below lives on disk.
 */
function pendingDir(): string {
  const shared = extensionContext?.globalStorageUri?.fsPath;
  if (shared) { return shared; }
  let user = 'user';
  try { user = String(userInfo().uid >= 0 ? userInfo().uid : userInfo().username); } catch { /* keep default */ }
  return join(tmpdir(), `autodev-vscode-oauth-${user}`);
}

async function withPendingLock<T>(work: () => Promise<T>): Promise<T> {
  const dir = pendingDir();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  return withExclusiveLock(join(dir, 'oauth-pending.lock'), work);
}

function claimedMarkerPath(): string {
  return join(pendingDir(), 'oauth-claimed');
}

function stateDigest(state: string): string {
  return createHash('sha256').update(state).digest('hex');
}

async function readClaimedMarker(): Promise<string> {
  try { return (await readFile(claimedMarkerPath(), 'utf8')).trim(); } catch { return ''; }
}

/** The redirect was ignored. The handler already told the user. */
class QuietCallbackIgnore extends Error {
  constructor() {
    super(alreadyConnectedMessage);
    this.name = 'QuietCallbackIgnore';
  }
}

interface IdeWaiter {
  state: string;
  signal: AbortSignal;
  resolve: (result: TokenExchangeResult) => void;
  reject: (err: Error) => void;
  disarm: () => void;
}

export interface OAuthDeps {
  log: (msg: string) => void;
  onConnected: () => void;
}

let ideWaiter: IdeWaiter | undefined;
let deps: OAuthDeps | undefined;
let extensionContext: vscode.ExtensionContext | undefined;
let signInGeneration = 0;
let signInInFlight = false;
let activeLoopback: LoopbackHandle | undefined;
let activeAbort: AbortController | undefined;
let activeMode: SignInMode | undefined;

function openWorkspaceRoots(): readonly string[] {
  return (vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri.fsPath);
}

async function readPending(context: vscode.ExtensionContext | undefined): Promise<PendingAuthorization | undefined> {
  if (!context) { return undefined; }
  let meta: unknown;
  try { meta = context.globalState.get(PENDING_STATE_KEY); } catch { meta = undefined; }
  let secret: string | undefined;
  try { secret = await context.secrets.get(PENDING_SECRET_KEY); } catch { secret = undefined; }
  return joinPendingRecord(meta, secret);
}

async function writePending(context: vscode.ExtensionContext | undefined, pending: PendingAuthorization): Promise<void> {
  if (!context) { throw new OAuthProtocolError('Sign-in could not store its verifier.'); }
  await context.globalState.update(PENDING_STATE_KEY, serializePendingMeta(pending));
  await context.secrets.store(PENDING_SECRET_KEY, serializePendingSecret(pending));
}

async function deletePending(context: vscode.ExtensionContext | undefined): Promise<void> {
  if (!context) { return; }
  await context.globalState.update(PENDING_STATE_KEY, undefined);
  try { await context.secrets.delete(PENDING_SECRET_KEY); } catch { /* already gone */ }
}

const callbackSession = new PendingCallbackSession(
  {
    read: () => withPendingLock(() => readPending(extensionContext)),
    write: (pending) => withPendingLock(() => writePending(extensionContext, pending)),
    delete: () => withPendingLock(() => deletePending(extensionContext)),
    claim: (state) => withPendingLock(async () => {
      // Another window may still see the record in its cached globalState.
      // The on-disk marker is the claim every window agrees on.
      if (await readClaimedMarker() === stateDigest(state)) { return undefined; }
      const current = await readPending(extensionContext);
      if (!current || current.state !== state) { return undefined; }
      await writeFile(claimedMarkerPath(), stateDigest(state), { mode: 0o600 });
      await deletePending(extensionContext);
      return current;
    }),
    putBack: (pending) => withPendingLock(async () => {
      const current = await readPending(extensionContext);
      if (current && current.state !== pending.state) { return false; }
      await writePending(extensionContext, pending);
      if (await readClaimedMarker() === stateDigest(pending.state)) {
        await unlink(claimedMarkerPath()).catch(() => undefined);
      }
      return true;
    }),
  },
  () => Date.now(),
  (pending) => vetoStoredPending(pending, openWorkspaceRoots()),
);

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
  const signal = activeAbort?.signal;
  const outcome = callbackSession.dispatch(callback, (pending, claimed) => (
    exchangeClaimedAuthorization({
      pending,
      callback: claimed,
      signal,
      now: Date.now(),
    }).catch((err: unknown) => {
      if (signal?.aborted) {
        throw new OAuthProtocolError('Sign-in cancelled.', 'access_denied');
      }
      throw err;
    })
  ));
  // Admission is synchronous. Disarm only once this state is the one in
  // flight, so a repeat delivery cannot time the real sign-in out.
  if (callback.state && ideWaiter?.state === callback.state && callbackSession.holds(callback.state)) {
    ideWaiter.disarm();
  }
  void settleIdeCallback(outcome, callback.state);
}

function armIdeExchange(state: string, signal: AbortSignal): Promise<TokenExchangeResult> {
  if (ideWaiter) {
    ideWaiter.reject(new OAuthProtocolError('Sign-in cancelled because a new one started.', 'access_denied'));
    ideWaiter = undefined;
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (callbackSession.holds(state)) { return; }
      finish(() => reject(new OAuthProtocolError('Sign-in timed out.')));
    }, callbackPendingMaxAgeMs);
    function finish(run: () => void): void {
      if (settled) { return; }
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      if (ideWaiter?.state === state) { ideWaiter = undefined; }
      run();
    }
    function onAbort(): void {
      finish(() => reject(new OAuthProtocolError('Sign-in cancelled.', 'access_denied')));
    }
    ideWaiter = {
      state,
      signal,
      resolve: (result) => finish(() => resolve(result)),
      reject: (err) => finish(() => reject(err)),
      disarm: () => clearTimeout(timer),
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort);
  });
}

async function settleIdeCallback(outcomePromise: Promise<DispatchOutcome>, state: string | undefined): Promise<void> {
  let outcome: DispatchOutcome;
  try {
    outcome = await outcomePromise;
  } catch (err) {
    const message = err instanceof Error ? redactOAuthText(err.message) : 'Sign-in failed.';
    outcome = { type: 'failed', message: `${message} Start Connect again.`, restored: false };
  }
  const waiter = state && ideWaiter?.state === state ? ideWaiter : undefined;
  if (outcome.type === 'ignored') {
    vscode.window.showInformationMessage(`AutoDev: ${outcome.message}`);
    if (waiter && outcome.reason !== 'consumed') {
      waiter.reject(new QuietCallbackIgnore());
    }
    return;
  }
  if (outcome.type === 'rejected') {
    vscode.window.showWarningMessage(`AutoDev: ${outcome.message}`);
    waiter?.reject(new OAuthCallbackFailed(outcome.message, undefined, outcome.keepPending));
    return;
  }
  if (outcome.type === 'failed') {
    if (outcome.oauthError === 'access_denied') {
      waiter?.reject(new OAuthProtocolError('Sign-in cancelled.', 'access_denied'));
      if (!waiter && !signInInFlight) {
        vscode.window.showInformationMessage('AutoDev: Sign-in cancelled.');
      }
      return;
    }
    vscode.window.showErrorMessage(`AutoDev: ${outcome.message}`);
    if (waiter) {
      waiter.reject(new OAuthCallbackFailed(outcome.message, outcome.oauthError, outcome.restored));
    } else if (!signInInFlight && outcome.pending) {
      const mode: SignInMode = isSignInMode(outcome.pending.mode)
        ? outcome.pending.mode
        : (outcome.pending.scope === 'memory' ? 'memory' : 'office');
      emitSignIn(mode, 'failed', outcome.message);
      deps?.log(`OAuth sign-in failed: ${outcome.message}`);
    }
    return;
  }
  if (waiter) {
    waiter.resolve(outcome.result);
    return;
  }
  // No waiter: the editor was reopened, Connect was cancelled, or a new
  // Connect started while this request was in flight. The code is already
  // redeemed, so keep the key.
  const next = deps;
  const context = extensionContext;
  if (!next || !context) { return; }
  const mode: SignInMode = isSignInMode(outcome.pending.mode)
    ? outcome.pending.mode
    : (outcome.pending.scope === 'memory' ? 'memory' : 'office');
  let issuer = '';
  try { issuer = new URL(outcome.pending.tokenUrl).origin; } catch { return; }
  try {
    await reportConnected(next, outcome.result, outcome.pending.workspaceRoot, issuer, context, mode);
  } catch (err) {
    const message = err instanceof Error ? redactOAuthText(err.message) : 'Sign-in failed.';
    emitSignIn(mode, 'failed', message);
    next.log(`OAuth sign-in failed: ${message}`);
    vscode.window.showErrorMessage(`AutoDev: ${message} Start Connect again.`);
  }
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
  // Let a redirect that is already exchanging finish and keep its key
  // before this attempt replaces the pending sign-in.
  await callbackSession.whenIdle();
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
  const pendingEpoch = callbackSession.begin();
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
        const result = choice.kind === 'loopback'
          ? await runOAuthSignIn({
            scope,
            issuer: origin,
            redirectUri,
            pending: new MemoryPendingAuth(),
            signal: abort.signal,
            armWaiter: (state, signal) => {
              if (!stillCurrent()) {
                return Promise.reject(new OAuthProtocolError('Sign-in cancelled.', 'access_denied'));
              }
              if (!loopback) {
                return Promise.reject(new OAuthProtocolError('Sign-in could not listen on 127.0.0.1.'));
              }
              loopback.expect(state);
              return withSignInDeadline(loopback.wait(signal));
            },
            open: async (authorizeUrl) => {
              if (!stillCurrent() || abort.signal.aborted) {
                throw new OAuthProtocolError('Sign-in cancelled.', 'access_denied');
              }
              const opened = await vscode.env.openExternal(vscode.Uri.parse(authorizeUrl));
              if (!opened) { throw new OAuthProtocolError('Could not open the browser for sign-in.'); }
            },
          })
          : await runIdeSignIn({
            scope,
            origin,
            redirectUri,
            root,
            mode,
            abort,
            epoch: pendingEpoch,
            stillCurrent,
          });
        if (!stillCurrent()) { return; }
        await reportConnected(next, result, root, origin, context, mode);
      },
    );
  } catch (err) {
    if (!stillCurrent()) { return; }
    if (err instanceof QuietCallbackIgnore) {
      emitSignIn(mode, 'idle');
      return;
    }
    const keepPending = err instanceof OAuthCallbackFailed && err.keepPending;
    if (!keepPending) {
      await callbackSession.clear(pendingEpoch).catch(() => undefined);
    }
    if (!stillCurrent()) { return; }
    if (err instanceof OAuthCallbackFailed) {
      // The redirect handler already showed the toast.
      if (err.oauthError === 'access_denied') {
        emitSignIn(mode, 'cancelled', 'Sign-in cancelled.');
        next.log('OAuth sign-in cancelled');
        return;
      }
      emitSignIn(mode, 'failed', err.message);
      next.log(`OAuth sign-in failed: ${err.message}`);
      return;
    }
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

async function runIdeSignIn(args: {
  scope: OAuthScope;
  origin: string;
  redirectUri: string;
  root: string;
  mode: SignInMode;
  abort: AbortController;
  epoch: number;
  stillCurrent: () => boolean;
}): Promise<TokenExchangeResult> {
  const started = startAuth({
    scope: args.scope,
    issuer: args.origin,
    redirectUri: args.redirectUri,
  });
  const done = armIdeExchange(started.state, args.abort.signal);
  void done.catch(() => undefined);
  try {
    await callbackSession.remember({
      state: started.state,
      codeVerifier: started.codeVerifier,
      startedAt: started.createdAt,
      redirectUri: started.redirectUri,
      clientId: started.clientId,
      scope: started.scope,
      tokenUrl: started.tokenUrl,
      workspaceRoot: args.root,
      mode: args.mode,
    }, args.epoch);
    if (!args.stillCurrent() || args.abort.signal.aborted) {
      throw new OAuthProtocolError('Sign-in cancelled.', 'access_denied');
    }
    const opened = await vscode.env.openExternal(vscode.Uri.parse(started.authorizeUrl));
    if (!opened) { throw new OAuthProtocolError('Could not open the browser for sign-in.'); }
    return await done;
  } catch (err) {
    if (ideWaiter?.state === started.state) {
      const wrapped = err instanceof Error ? err : new OAuthProtocolError('Sign-in failed.');
      ideWaiter.reject(wrapped);
    }
    throw err;
  }
}

function isSignInMode(value: unknown): value is SignInMode {
  return value === 'office' || value === 'office-custom' || value === 'memory' || value === 'paste';
}
