import { open, stat, unlink } from 'node:fs/promises';
import {
  type CallbackResult,
  type FetchLike,
  finishFromCallback,
  isAllowedRedirectUri,
  isTrustedTokenEndpoint,
  MemoryPendingAuth,
  type MemoryToken,
  OAUTH_CLIENT_ID,
  type OfficeToken,
  OAuthProtocolError,
  type OAuthScope,
  redactOAuthText,
} from './oauthClient';

// ---------------------------------------------------------------------------
// Single-use OAuth redirect (vscode://…/connect).
//
// The browser completion page opens the redirect on its own and also offers
// "Open again". The service treats a second presentation of the same
// authorization code as a replay and revokes the key it just minted
// (RFC 6749 §4.1.2). The URI handler therefore exchanges a code only when
// its state matches a pending sign-in this extension started, forgets that
// pending record before the token request, and ignores anything else.
// ---------------------------------------------------------------------------

/** A redirect older than this is not exchanged. Strictly greater than 10 minutes. */
export const CALLBACK_PENDING_MAX_AGE_MS = 10 * 60 * 1000;

/** Info toast for a repeated, unknown, or expired redirect. Never an error. */
export const ALREADY_CONNECTED_MESSAGE = 'Already connected — you can close the browser tab';

export interface PendingAuthorization {
  state: string;
  codeVerifier: string;
  startedAt: number;
  redirectUri: string;
  clientId: string;
  scope: OAuthScope;
  tokenUrl: string;
  workspaceRoot: string;
  /** Card mode that started it (`office`, `office-custom`, `memory`). */
  mode?: string;
}

/** Non-secret half of a pending sign-in. The verifier is not in here. */
export interface PendingAuthorizationMeta {
  state: string;
  startedAt: number;
  redirectUri: string;
  clientId: string;
  scope: OAuthScope;
  tokenUrl: string;
  workspaceRoot: string;
  mode?: string;
}

export interface PendingAuthRepository {
  read(): Promise<PendingAuthorization | undefined>;
  write(pending: PendingAuthorization): Promise<void>;
  /** Remove the pending record. Resolves only after storage no longer has it. */
  delete(): Promise<void>;
  /**
   * If `state` is still the stored sign-in, remove it and return it.
   * Otherwise return undefined. Two callers, including two editor windows,
   * must not both receive the record.
   */
  claim(state: string): Promise<PendingAuthorization | undefined>;
  /**
   * Put a claimed sign-in back after the token request never left the machine.
   * Does nothing if a different sign-in is stored now.
   */
  putBack(pending: PendingAuthorization): Promise<boolean>;
}

/** A lock file older than this is leftover from a crashed window. */
const LOCK_STALE_MS = 30_000;

/**
 * One critical section across editor windows. The lock file is the claim.
 * Storage reads and writes of the pending sign-in run inside it so one
 * window cannot exchange a code another window already took.
 */
export async function withExclusiveLock<T>(lockPath: string, work: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      handle = await open(lockPath, 'wx');
    } catch (err) {
      const code = err && typeof err === 'object' && 'code' in err ? String(err.code) : '';
      if (code !== 'EEXIST') { throw err; }
      let stale = false;
      try {
        const info = await stat(lockPath);
        stale = Date.now() - info.mtimeMs > LOCK_STALE_MS;
      } catch {
        stale = true;
      }
      if (Date.now() > deadline) {
        throw new OAuthProtocolError('Could not store the sign-in. Start Connect again.');
      }
      if (stale) {
        // unlink can fail (a lock owned by another user, a read-only dir).
        // Fall through to the wait so this never spins without a deadline.
        const removed = await unlink(lockPath).then(() => true, () => false);
        if (removed) { continue; }
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
      continue;
    }
    try {
      return await work();
    } finally {
      await handle.close().catch(() => undefined);
      await unlink(lockPath).catch(() => undefined);
    }
  }
}

export type TokenExchangeResult =
  | { scope: 'office'; office: OfficeToken }
  | { scope: 'memory'; memory: MemoryToken };

export interface CallbackVeto {
  message: string;
  /** Drop the saved sign-in so a later redirect cannot exchange it. */
  consume: boolean;
}

export type DispatchOutcome =
  | { type: 'exchanged'; result: TokenExchangeResult; pending: PendingAuthorization }
  | { type: 'ignored'; reason: 'unknown' | 'consumed' | 'expired'; message: string }
  | { type: 'rejected'; message: string; keepPending: boolean }
  | { type: 'failed'; message: string; restored: boolean; oauthError?: string; pending?: PendingAuthorization };

/**
 * The redirect handler rejected the callback, or the token request failed.
 * `keepPending` means the saved sign-in was put back and must not be cleared
 * again by the caller (a transport failure, or a veto that left it in place).
 */
export class OAuthCallbackFailed extends OAuthProtocolError {
  readonly keepPending: boolean;
  constructor(message: string, oauthError: string | undefined, keepPending: boolean) {
    super(message, oauthError);
    this.name = 'OAuthCallbackFailed';
    this.keepPending = keepPending;
  }
}

export function serializePendingSecret(pending: PendingAuthorization): string {
  return JSON.stringify({
    state: pending.state,
    codeVerifier: pending.codeVerifier,
    startedAt: pending.startedAt,
  });
}

export function serializePendingMeta(pending: PendingAuthorization): PendingAuthorizationMeta {
  return {
    state: pending.state,
    startedAt: pending.startedAt,
    redirectUri: pending.redirectUri,
    clientId: pending.clientId,
    scope: pending.scope,
    tokenUrl: pending.tokenUrl,
    workspaceRoot: pending.workspaceRoot,
    ...(pending.mode ? { mode: pending.mode } : {}),
  };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) { return undefined; }
  return value as Record<string, unknown>;
}

function startedAtOf(value: Record<string, unknown>): number | undefined {
  if (typeof value.startedAt === 'number' && Number.isFinite(value.startedAt)) { return value.startedAt; }
  // Records written before `startedAt` existed.
  if (typeof value.createdAt === 'number' && Number.isFinite(value.createdAt)) { return value.createdAt; }
  return undefined;
}

function verifierOf(value: Record<string, unknown>): string {
  if (typeof value.codeVerifier === 'string' && value.codeVerifier.length > 0) { return value.codeVerifier; }
  if (typeof value.code_verifier === 'string' && value.code_verifier.length > 0) { return value.code_verifier; }
  return '';
}

/**
 * Join the globalState metadata and the SecretStorage verifier.
 * Either half missing, or the two states disagreeing, is not a usable sign-in.
 */
export function joinPendingRecord(meta: unknown, secretRaw: string | undefined): PendingAuthorization | undefined {
  const stored = asRecord(meta);
  if (!stored || typeof secretRaw !== 'string' || secretRaw.length === 0) { return undefined; }
  let secret: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(secretRaw);
    const record = asRecord(parsed);
    if (!record) { return undefined; }
    secret = record;
  } catch {
    return undefined;
  }
  const state = typeof stored.state === 'string' ? stored.state : '';
  const secretState = typeof secret.state === 'string' ? secret.state : '';
  const codeVerifier = verifierOf(secret);
  const startedAt = startedAtOf(stored) ?? startedAtOf(secret);
  const scope = stored.scope === 'office' || stored.scope === 'memory' ? stored.scope : undefined;
  if (!state || state !== secretState || !codeVerifier || startedAt === undefined || !scope) { return undefined; }
  if (typeof stored.redirectUri !== 'string' || typeof stored.clientId !== 'string') { return undefined; }
  if (typeof stored.tokenUrl !== 'string' || typeof stored.workspaceRoot !== 'string') { return undefined; }
  const pending: PendingAuthorization = {
    state,
    codeVerifier,
    startedAt,
    redirectUri: stored.redirectUri,
    clientId: stored.clientId,
    scope,
    tokenUrl: stored.tokenUrl,
    workspaceRoot: stored.workspaceRoot,
  };
  if (typeof stored.mode === 'string' && stored.mode.length > 0) { pending.mode = stored.mode; }
  return pending;
}

/**
 * Refuse a saved sign-in this process should not turn into a token.
 * A foreign workspace is left in place so the window that started it can
 * still finish. Anything else is discarded.
 */
export function vetoStoredPending(
  pending: PendingAuthorization,
  openRoots: readonly string[],
): CallbackVeto | undefined {
  const trusted = pending.clientId === OAUTH_CLIENT_ID
    && (pending.scope === 'office' || pending.scope === 'memory')
    && isAllowedRedirectUri(pending.redirectUri)
    && isTrustedTokenEndpoint(pending.tokenUrl);
  if (!trusted) {
    return { message: 'Saved sign-in was not usable. Try again.', consume: true };
  }
  if (!openRoots.includes(pending.workspaceRoot)) {
    return { message: 'Open the workspace this sign-in started in, then try again.', consume: false };
  }
  return undefined;
}

/** The token request never left the machine, and the user did not cancel it. */
export function isRetryableExchangeFailure(err: unknown): boolean {
  if (!(err instanceof OAuthProtocolError) || err.oauthError) { return false; }
  if (!err.message.startsWith('Could not reach the token endpoint.')) { return false; }
  if (/abort/i.test(err.message)) { return false; }
  return true;
}

export function actionableExchangeMessage(err: unknown, restored: boolean): string {
  if (err instanceof OAuthProtocolError && err.oauthError === 'access_denied') {
    return 'Sign-in cancelled.';
  }
  const base = err instanceof Error ? redactOAuthText(err.message) : 'Sign-in failed.';
  if (restored) {
    return `${base} Open again from the browser tab, or start Connect again.`;
  }
  return `${base} Start Connect again.`;
}

function ignored(reason: 'unknown' | 'consumed' | 'expired'): DispatchOutcome {
  return { type: 'ignored', reason, message: ALREADY_CONNECTED_MESSAGE };
}

/**
 * Exchange one claimed pending sign-in. The caller has already forgotten
 * the pending record. `now` is the pending record's start time so the
 * in-memory single-use box is not also expired by the longer client TTL.
 */
export async function exchangeClaimedAuthorization(args: {
  pending: PendingAuthorization;
  callback: CallbackResult;
  fetchImpl?: FetchLike;
  signal?: AbortSignal;
  now?: number;
}): Promise<TokenExchangeResult> {
  const box = new MemoryPendingAuth();
  box.put({
    state: args.pending.state,
    codeVerifier: args.pending.codeVerifier,
    redirectUri: args.pending.redirectUri,
    clientId: args.pending.clientId,
    scope: args.pending.scope,
    tokenUrl: args.pending.tokenUrl,
    createdAt: args.pending.startedAt,
  });
  return finishFromCallback({
    pending: box,
    callback: args.callback,
    expectedState: args.pending.state,
    now: args.now ?? args.pending.startedAt,
    fetchImpl: args.fetchImpl,
    signal: args.signal,
  });
}

/**
 * Pending sign-in for the IDE redirect, plus the synchronous admission lock.
 *
 * Two URI events can run in the same turn. `dispatch` records the state
 * before its first await, so the second event cannot exchange.
 */
export class PendingCallbackSession {
  private pending: PendingAuthorization | undefined;
  private hydrated = false;
  private generation = 0;
  private active = 0;
  private readonly idle: Array<() => void> = [];
  private readonly inflight = new Set<string>();
  private tail: Promise<void> = Promise.resolve();
  private readonly repo: PendingAuthRepository;
  private readonly now: () => number;
  private readonly veto: ((pending: PendingAuthorization) => CallbackVeto | undefined) | undefined;

  constructor(
    repo: PendingAuthRepository,
    now: () => number,
    veto?: (pending: PendingAuthorization) => CallbackVeto | undefined,
  ) {
    this.repo = repo;
    this.now = now;
    this.veto = veto;
  }

  /** True while a redirect for `state` is admitted and not yet finished. */
  holds(state: string): boolean {
    return this.inflight.has(state);
  }

  /** Resolves when no redirect is inside `dispatch`. */
  whenIdle(): Promise<void> {
    if (this.active === 0) { return Promise.resolve(); }
    return new Promise((resolve) => { this.idle.push(resolve); });
  }

  /**
   * Start a sign-in. Drops any previous pending record from memory and
   * queues a storage delete that a newer `remember` can supersede.
   */
  begin(): number {
    this.generation += 1;
    const generation = this.generation;
    this.pending = undefined;
    this.hydrated = true;
    void this.queued(async () => {
      if (this.generation !== generation) { return; }
      if (this.pending) { return; }
      await this.repo.delete();
    }).catch(() => undefined);
    return generation;
  }

  async remember(pending: PendingAuthorization, generation: number): Promise<void> {
    if (generation !== this.generation) { return; }
    this.pending = pending;
    this.hydrated = true;
    await this.queued(async () => {
      if (generation !== this.generation) { return; }
      if (this.pending?.state !== pending.state) { return; }
      await this.repo.write(pending);
    });
  }

  /**
   * Forget the pending sign-in started with `generation`.
   * A newer sign-in (a different generation) is left alone.
   */
  async clear(generation: number): Promise<void> {
    if (generation !== this.generation) { return; }
    this.pending = undefined;
    this.hydrated = true;
    await this.queued(async () => {
      if (this.generation !== generation) { return; }
      if (this.pending) { return; }
      await this.repo.delete();
    });
  }

  /**
   * Handle one redirect. Invoke it synchronously from the URI handler:
   * admission runs before the first await.
   */
  dispatch(
    callback: CallbackResult,
    exchange: (pending: PendingAuthorization, callback: CallbackResult) => Promise<TokenExchangeResult>,
  ): Promise<DispatchOutcome> {
    const state = callback.state ?? '';
    if (!state || this.inflight.has(state)) {
      return Promise.resolve(ignored(state ? 'consumed' : 'unknown'));
    }
    this.inflight.add(state);
    this.active += 1;
    return this.finish(state, callback, exchange).finally(() => {
      this.inflight.delete(state);
      this.active -= 1;
      if (this.active === 0) {
        const waiting = this.idle.splice(0);
        for (const resolve of waiting) { resolve(); }
      }
    });
  }

  private queued<T>(work: () => Promise<T>): Promise<T> {
    const run = this.tail.then(work, work);
    this.tail = run.then(() => undefined, () => undefined);
    return run;
  }

  private async hydrate(): Promise<void> {
    if (this.hydrated) { return; }
    await this.queued(async () => {
      if (this.hydrated) { return; }
      const stored = await this.repo.read();
      if (this.hydrated) { return; }
      this.pending = stored;
      this.hydrated = true;
    });
  }

  private async restore(pending: PendingAuthorization, seen: number): Promise<void> {
    if (this.generation !== seen) { return; }
    this.pending = pending;
    this.hydrated = true;
    await this.queued(async () => {
      if (this.generation !== seen) { return; }
      if (this.pending?.state !== pending.state) { return; }
      const wrote = await this.repo.putBack(pending);
      if (!wrote && this.pending?.state === pending.state) { this.pending = undefined; }
    });
  }

  private async finish(
    state: string,
    callback: CallbackResult,
    exchange: (pending: PendingAuthorization, callback: CallbackResult) => Promise<TokenExchangeResult>,
  ): Promise<DispatchOutcome> {
    await this.hydrate();
    const pending = this.pending;
    if (!pending || pending.state !== state) {
      return ignored('unknown');
    }
    const seen = this.generation;
    if (this.now() - pending.startedAt > CALLBACK_PENDING_MAX_AGE_MS) {
      this.pending = undefined;
      await this.repo.claim(state);
      return ignored('expired');
    }
    const veto = this.veto?.(pending);
    if (veto) {
      if (veto.consume) {
        this.pending = undefined;
        await this.repo.claim(state);
      }
      return { type: 'rejected', message: veto.message, keepPending: !veto.consume };
    }
    // Take the stored verifier before the token request. A second delivery
    // in this turn already lost admission. Another window, whose memory
    // still has a copy, loses `claim` and does not post the code again.
    this.pending = undefined;
    let claimed: PendingAuthorization | undefined;
    try {
      claimed = await this.repo.claim(state);
    } catch (err) {
      this.pending = pending;
      throw err;
    }
    if (!claimed) { return ignored('consumed'); }
    const taken = claimed;
    try {
      const result = await exchange(taken, callback);
      // The code was redeemed. Keep the key even if Connect was started
      // again while the token request was in flight.
      return { type: 'exchanged', result, pending: taken };
    } catch (err) {
      const oauthError = err instanceof OAuthProtocolError ? err.oauthError : undefined;
      const restored = this.generation === seen && isRetryableExchangeFailure(err);
      if (restored) {
        await this.restore(taken, seen);
      }
      return {
        type: 'failed',
        message: actionableExchangeMessage(err, restored),
        restored,
        pending: taken,
        ...(oauthError ? { oauthError } : {}),
      };
    }
  }
}
