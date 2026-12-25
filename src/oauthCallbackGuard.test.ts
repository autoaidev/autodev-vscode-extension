import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ALREADY_CONNECTED_MESSAGE,
  CALLBACK_PENDING_MAX_AGE_MS,
  type CallbackVeto,
  exchangeClaimedAuthorization,
  joinPendingRecord,
  type PendingAuthorization,
  type PendingAuthRepository,
  PendingCallbackSession,
  serializePendingMeta,
  serializePendingSecret,
  vetoStoredPending,
  withExclusiveLock,
} from './oauthCallbackGuard.ts';
import { OAuthProtocolError, type FetchLike } from './oauthClient.ts';

const NOW = 1_700_000_000_000;

function pending(over: Partial<PendingAuthorization> = {}): PendingAuthorization {
  return {
    state: 'state-1',
    codeVerifier: 'verifier-1',
    startedAt: NOW,
    redirectUri: 'vscode://autoaidev.autoaidev/connect',
    clientId: 'autodev-vscode',
    scope: 'memory',
    tokenUrl: 'https://syntheticmem.com/oauth/token',
    workspaceRoot: '/work/demo',
    mode: 'memory',
    ...over,
  };
}

function memoryJson(ok: boolean): string {
  return JSON.stringify(ok ? {
    access_token: 'agt_permanent',
    token_type: 'Bearer',
    agent: { id: '9', name: 'Ada' },
    mcp_url: 'https://syntheticmem.com/api/mcp',
  } : { error: 'invalid_grant', error_description: 'replay' });
}

function repoOf(initial?: PendingAuthorization): PendingAuthRepository & {
  events: string[];
  current(): PendingAuthorization | undefined;
} {
  let stored = initial;
  const events: string[] = [];
  let tail: Promise<void> = Promise.resolve();
  function locked<T>(work: () => Promise<T>): Promise<T> {
    const run = tail.then(work, work);
    tail = run.then(() => undefined, () => undefined);
    return run;
  }
  return {
    events,
    current: () => stored,
    read: () => locked(async () => {
      events.push('read');
      return stored;
    }),
    write: (next) => locked(async () => {
      events.push('write');
      stored = next;
    }),
    delete: () => locked(async () => {
      events.push('delete');
      stored = undefined;
    }),
    claim: (state) => locked(async () => {
      if (!stored || stored.state !== state) { return undefined; }
      const taken = stored;
      stored = undefined;
      events.push('delete');
      return taken;
    }),
    putBack: (next) => locked(async () => {
      if (stored && stored.state !== next.state) { return false; }
      events.push('write');
      stored = next;
      return true;
    }),
  };
}

function memoryResult(): { scope: 'memory'; memory: { access_token: string; token_type: 'Bearer'; agent: { id: string; name: string }; mcp_url: string } } {
  return {
    scope: 'memory',
    memory: {
      access_token: 'agt_permanent',
      token_type: 'Bearer',
      agent: { id: '9', name: 'Ada' },
      mcp_url: 'https://syntheticmem.com/api/mcp',
    },
  };
}

function okFetch(posts: { n: number }): FetchLike {
  return async (_url, init) => {
    posts.n += 1;
    const body = new URLSearchParams(init.body);
    assert.equal(body.get('grant_type'), 'authorization_code');
    assert.equal(body.get('code'), 'good-code');
    assert.equal(body.get('code_verifier'), 'verifier-1');
    assert.equal(body.get('client_id'), 'autodev-vscode');
    assert.equal(body.has('client_secret'), false);
    return { status: 200, async text() { return memoryJson(true); } };
  };
}

test('pending secret stores state, code verifier, and startedAt, and the metadata does not', () => {
  const saved = pending();
  const secret = JSON.parse(serializePendingSecret(saved)) as Record<string, unknown>;
  assert.deepEqual(secret, { state: 'state-1', codeVerifier: 'verifier-1', startedAt: NOW });
  const meta = serializePendingMeta(saved);
  assert.equal(JSON.stringify(meta).includes('verifier-1'), false);
  const joined = joinPendingRecord(meta, serializePendingSecret(saved));
  assert.equal(joined?.codeVerifier, 'verifier-1');
  assert.equal(joined?.startedAt, NOW);
  const legacy = joinPendingRecord(
    { ...meta, startedAt: undefined, createdAt: NOW - 5 },
    JSON.stringify({ state: 'state-1', code_verifier: 'verifier-1' }),
  );
  assert.equal(legacy?.startedAt, NOW - 5);
  assert.equal(legacy?.codeVerifier, 'verifier-1');
  assert.equal(joinPendingRecord(meta, JSON.stringify({ state: 'other', codeVerifier: 'verifier-1' })), undefined);
  assert.equal(joinPendingRecord(meta, undefined), undefined);
});

test('happy path exchanges once, and only after the pending record is gone', async () => {
  const posts = { n: 0 };
  const repo = repoOf();
  const session = new PendingCallbackSession(repo, () => NOW);
  const epoch = session.begin();
  await session.remember(pending(), epoch);
  let deletedBeforeExchange = false;
  const outcome = await session.dispatch(
    { code: 'good-code', state: 'state-1' },
    async (claimed, callback) => {
      deletedBeforeExchange = repo.current() === undefined && repo.events.includes('delete');
      return exchangeClaimedAuthorization({
        pending: claimed,
        callback,
        fetchImpl: okFetch(posts),
        now: NOW,
      });
    },
  );
  assert.equal(outcome.type, 'exchanged');
  if (outcome.type !== 'exchanged') { return; }
  assert.equal(outcome.result.scope, 'memory');
  if (outcome.result.scope !== 'memory') { return; }
  assert.equal(outcome.result.memory.access_token, 'agt_permanent');
  assert.equal(posts.n, 1);
  assert.equal(deletedBeforeExchange, true);
  assert.equal(repo.current(), undefined);
  const again = await session.dispatch(
    { code: 'good-code', state: 'state-1' },
    async () => { throw new Error('second exchange'); },
  );
  assert.deepEqual(again, { type: 'ignored', reason: 'unknown', message: ALREADY_CONNECTED_MESSAGE });
  assert.equal(posts.n, 1);
});

test('two redirects in the same turn exchange the code once', async () => {
  const posts = { n: 0 };
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const fetchImpl: FetchLike = async (_url, init) => {
    posts.n += 1;
    assert.equal(new URLSearchParams(init.body).get('code'), 'good-code');
    await gate;
    return { status: 200, async text() { return memoryJson(true); } };
  };
  const session = new PendingCallbackSession(repoOf(), () => NOW);
  const epoch = session.begin();
  await session.remember(pending(), epoch);
  const callback = { code: 'good-code', state: 'state-1' };
  const exchange = (claimed: PendingAuthorization, cb: { code?: string; state?: string }) =>
    exchangeClaimedAuthorization({ pending: claimed, callback: cb, fetchImpl, now: NOW });
  const first = session.dispatch(callback, exchange);
  const second = session.dispatch(callback, exchange);
  const ignored = await second;
  assert.equal(ignored.type, 'ignored');
  if (ignored.type === 'ignored') {
    assert.equal(ignored.reason, 'consumed');
    assert.equal(ignored.message, ALREADY_CONNECTED_MESSAGE);
  }
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(posts.n, 1);
  if (!release) { throw new Error('gate was not armed'); }
  release();
  const exchanged = await first;
  assert.equal(exchanged.type, 'exchanged');
  assert.equal(posts.n, 1);
});

test('an unknown state is ignored and does not exchange', async () => {
  let exchanges = 0;
  const repo = repoOf();
  const session = new PendingCallbackSession(repo, () => NOW);
  const epoch = session.begin();
  await session.remember(pending(), epoch);
  const outcome = await session.dispatch({ code: 'good-code', state: 'nope' }, async () => {
    exchanges += 1;
    throw new Error('must not exchange');
  });
  assert.deepEqual(outcome, { type: 'ignored', reason: 'unknown', message: ALREADY_CONNECTED_MESSAGE });
  assert.equal(exchanges, 0);
  assert.equal(repo.current()?.state, 'state-1');
  const noState = await session.dispatch({ code: 'good-code' }, async () => {
    exchanges += 1;
    throw new Error('must not exchange');
  });
  assert.equal(noState.type, 'ignored');
  assert.equal(exchanges, 0);
});

test('a redirect older than 10 minutes is ignored with the already-connected message', async () => {
  let exchanges = 0;
  const repo = repoOf();
  const session = new PendingCallbackSession(repo, () => NOW);
  const epoch = session.begin();
  await session.remember(pending({ startedAt: NOW - CALLBACK_PENDING_MAX_AGE_MS - 1 }), epoch);
  const expired = await session.dispatch({ code: 'good-code', state: 'state-1' }, async () => {
    exchanges += 1;
    throw new Error('must not exchange');
  });
  assert.deepEqual(expired, { type: 'ignored', reason: 'expired', message: ALREADY_CONNECTED_MESSAGE });
  assert.equal(exchanges, 0);
  assert.equal(repo.current(), undefined);

  const fresh = new PendingCallbackSession(repoOf(), () => NOW);
  const freshEpoch = fresh.begin();
  await fresh.remember(pending({ startedAt: NOW - CALLBACK_PENDING_MAX_AGE_MS }), freshEpoch);
  const boundary = await fresh.dispatch({ code: 'good-code', state: 'state-1' }, async () => ({
    scope: 'memory' as const,
    memory: {
      access_token: 'agt_permanent',
      token_type: 'Bearer' as const,
      agent: { id: '9', name: 'Ada' },
      mcp_url: 'https://syntheticmem.com/api/mcp',
    },
  }));
  assert.equal(boundary.type, 'exchanged');
});

test('a token request that never reaches the server restores the pending sign-in', async () => {
  let exchanges = 0;
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const repo = repoOf();
  const session = new PendingCallbackSession(repo, () => NOW);
  const epoch = session.begin();
  await session.remember(pending(), epoch);
  const exchange = async () => {
    exchanges += 1;
    await gate;
    throw new OAuthProtocolError('Could not reach the token endpoint. ECONNRESET');
  };
  const first = session.dispatch({ code: 'good-code', state: 'state-1' }, exchange);
  const duplicate = await session.dispatch({ code: 'good-code', state: 'state-1' }, exchange);
  assert.equal(duplicate.type, 'ignored');
  if (duplicate.type === 'ignored') { assert.equal(duplicate.message, ALREADY_CONNECTED_MESSAGE); }
  if (!release) { throw new Error('gate was not armed'); }
  release();
  const failed = await first;
  assert.equal(failed.type, 'failed');
  if (failed.type !== 'failed') { return; }
  assert.equal(failed.restored, true);
  assert.match(failed.message, /Open again from the browser tab, or start Connect again\./);
  assert.equal(failed.message.includes('verifier-1'), false);
  assert.equal(exchanges, 1);
  assert.equal(repo.current()?.codeVerifier, 'verifier-1');

  const retry = await session.dispatch({ code: 'good-code', state: 'state-1' }, async () => {
    exchanges += 1;
    return {
      scope: 'memory' as const,
      memory: {
        access_token: 'agt_permanent',
        token_type: 'Bearer' as const,
        agent: { id: '9', name: 'Ada' },
        mcp_url: 'https://syntheticmem.com/api/mcp',
      },
    };
  });
  assert.equal(retry.type, 'exchanged');
  assert.equal(exchanges, 2);
});

test('a server rejection is not restored and is not exchanged again', async () => {
  const posts = { n: 0 };
  const fetchImpl: FetchLike = async () => {
    posts.n += 1;
    return { status: 400, async text() { return memoryJson(false); } };
  };
  const repo = repoOf();
  const session = new PendingCallbackSession(repo, () => NOW);
  const epoch = session.begin();
  await session.remember(pending(), epoch);
  const exchange = (claimed: PendingAuthorization, callback: { code?: string; state?: string }) =>
    exchangeClaimedAuthorization({ pending: claimed, callback, fetchImpl, now: NOW });
  const failed = await session.dispatch({ code: 'good-code', state: 'state-1' }, exchange);
  assert.equal(failed.type, 'failed');
  if (failed.type !== 'failed') { return; }
  assert.equal(failed.restored, false);
  assert.equal(failed.oauthError, 'invalid_grant');
  assert.match(failed.message, /Start Connect again\./);
  assert.equal(repo.current(), undefined);
  const again = await session.dispatch({ code: 'good-code', state: 'state-1' }, exchange);
  assert.equal(again.type, 'ignored');
  if (again.type === 'ignored') { assert.equal(again.message, ALREADY_CONNECTED_MESSAGE); }
  assert.equal(posts.n, 1);
});

test('access_denied does not call the token endpoint', async () => {
  const posts = { n: 0 };
  const session = new PendingCallbackSession(repoOf(), () => NOW);
  const epoch = session.begin();
  await session.remember(pending(), epoch);
  const outcome = await session.dispatch(
    { error: 'access_denied', state: 'state-1' },
    (claimed, callback) => exchangeClaimedAuthorization({
      pending: claimed,
      callback,
      fetchImpl: async () => { posts.n += 1; throw new Error('must not exchange'); },
      now: NOW,
    }),
  );
  assert.equal(outcome.type, 'failed');
  if (outcome.type !== 'failed') { return; }
  assert.equal(outcome.oauthError, 'access_denied');
  assert.equal(outcome.message, 'Sign-in cancelled.');
  assert.equal(outcome.restored, false);
  assert.equal(posts.n, 0);
});

test('a cancelled token request is not restored for Open again', async () => {
  const repo = repoOf();
  const session = new PendingCallbackSession(repo, () => NOW);
  const epoch = session.begin();
  await session.remember(pending(), epoch);
  const outcome = await session.dispatch({ code: 'good-code', state: 'state-1' }, async () => {
    throw new OAuthProtocolError('Could not reach the token endpoint. This operation was aborted');
  });
  assert.equal(outcome.type, 'failed');
  if (outcome.type !== 'failed') { return; }
  assert.equal(outcome.restored, false);
  assert.equal(repo.current(), undefined);
});

test('the wrong workspace is not exchanged and the pending sign-in stays', async () => {
  let exchanges = 0;
  const saved = pending();
  const repo = repoOf();
  const veto = (candidate: PendingAuthorization): CallbackVeto | undefined => vetoStoredPending(candidate, ['/elsewhere']);
  const session = new PendingCallbackSession(repo, () => NOW, veto);
  const epoch = session.begin();
  await session.remember(saved, epoch);
  const outcome = await session.dispatch({ code: 'good-code', state: 'state-1' }, async () => {
    exchanges += 1;
    throw new Error('must not exchange');
  });
  assert.equal(outcome.type, 'rejected');
  if (outcome.type !== 'rejected') { return; }
  assert.equal(outcome.keepPending, true);
  assert.match(outcome.message, /Open the workspace/);
  assert.equal(exchanges, 0);
  assert.equal(repo.current()?.state, 'state-1');
});

test('an untrusted saved sign-in is discarded and not exchanged', async () => {
  let exchanges = 0;
  const repo = repoOf();
  const session = new PendingCallbackSession(
    repo,
    () => NOW,
    (candidate) => vetoStoredPending(candidate, [candidate.workspaceRoot]),
  );
  const epoch = session.begin();
  await session.remember(pending({ tokenUrl: 'http://evil.example/oauth/token' }), epoch);
  const outcome = await session.dispatch({ code: 'good-code', state: 'state-1' }, async () => {
    exchanges += 1;
    throw new Error('must not exchange');
  });
  assert.equal(outcome.type, 'rejected');
  if (outcome.type !== 'rejected') { return; }
  assert.equal(outcome.keepPending, false);
  assert.equal(exchanges, 0);
  assert.equal(repo.current(), undefined);
});

test('the token request waits until the pending record has been deleted', async () => {
  const events: string[] = [];
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let stored: PendingAuthorization | undefined;
  const repo: PendingAuthRepository = {
    async read() { return stored; },
    async write(next) { stored = next; events.push('write'); },
    async delete() {
      events.push('delete-start');
      await gate;
      stored = undefined;
      events.push('delete-end');
    },
    async claim(state) {
      if (!stored || stored.state !== state) { return undefined; }
      const taken = stored;
      stored = undefined;
      events.push('delete-start');
      await gate;
      events.push('delete-end');
      return taken;
    },
    async putBack(next) {
      if (stored && stored.state !== next.state) { return false; }
      stored = next;
      events.push('write');
      return true;
    },
  };
  const session = new PendingCallbackSession(repo, () => NOW);
  const epoch = session.begin();
  await session.remember(pending(), epoch);
  const outcome = session.dispatch({ code: 'good-code', state: 'state-1' }, async () => {
    events.push('exchange');
    assert.equal(stored, undefined);
    return {
      scope: 'memory' as const,
      memory: {
        access_token: 'agt_permanent',
        token_type: 'Bearer' as const,
        agent: { id: '9', name: 'Ada' },
        mcp_url: 'https://syntheticmem.com/api/mcp',
      },
    };
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(events, ['write', 'delete-start']);
  if (!release) { throw new Error('gate was not armed'); }
  release();
  assert.equal((await outcome).type, 'exchanged');
  assert.deepEqual(events, ['write', 'delete-start', 'delete-end', 'exchange']);
});

test('another window cannot exchange a code this window already claimed', async () => {
  const repo = repoOf();
  const starter = new PendingCallbackSession(repo, () => NOW);
  const other = new PendingCallbackSession(repo, () => NOW);
  const epoch = starter.begin();
  await starter.remember(pending(), epoch);
  let posts = 0;
  const exchange = async (): Promise<ReturnType<typeof memoryResult>> => {
    posts += 1;
    return memoryResult();
  };
  const callback = { code: 'good-code', state: 'state-1' };
  const first = await other.dispatch(callback, exchange);
  assert.equal(first.type, 'exchanged');
  const again = await starter.dispatch(callback, exchange);
  assert.equal(again.type, 'ignored');
  if (again.type === 'ignored') {
    assert.equal(again.reason, 'consumed');
    assert.equal(again.message, ALREADY_CONNECTED_MESSAGE);
  }
  assert.equal(posts, 1);
  assert.equal(repo.current(), undefined);
});

test('two windows admitted together exchange the code once', async () => {
  const repo = repoOf();
  const firstWindow = new PendingCallbackSession(repo, () => NOW);
  const secondWindow = new PendingCallbackSession(repo, () => NOW);
  const epoch = firstWindow.begin();
  await firstWindow.remember(pending(), epoch);
  let posts = 0;
  const callback = { code: 'good-code', state: 'state-1' };
  const exchange = async (): Promise<ReturnType<typeof memoryResult>> => {
    posts += 1;
    return memoryResult();
  };
  const [left, right] = await Promise.all([
    firstWindow.dispatch(callback, exchange),
    secondWindow.dispatch(callback, exchange),
  ]);
  const exchanged = [left, right].filter((outcome) => outcome.type === 'exchanged');
  assert.equal(exchanged.length, 1);
  assert.equal(posts, 1);
  assert.equal(repo.current(), undefined);
});

test('a key minted while Connect starts again is still returned', async () => {
  const repo = repoOf();
  const session = new PendingCallbackSession(repo, () => NOW);
  const epoch = session.begin();
  await session.remember(pending(), epoch);
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const outcome = session.dispatch({ code: 'good-code', state: 'state-1' }, async () => {
    const next = session.begin();
    await session.remember(pending({ state: 'state-2' }), next);
    await gate;
    return memoryResult();
  });
  await new Promise((resolve) => setImmediate(resolve));
  if (!release) { throw new Error('gate was not armed'); }
  release();
  const exchanged = await outcome;
  assert.equal(exchanged.type, 'exchanged');
  assert.equal(repo.current()?.state, 'state-2');
});

test('withExclusiveLock lets one critical section in at a time and replaces a stale lock', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'autodev-oauth-lock-'));
  try {
    const lockPath = join(dir, 'pending.lock');
    let inside = 0;
    let max = 0;
    const work = (): Promise<void> => withExclusiveLock(lockPath, async () => {
      inside += 1;
      max = Math.max(max, inside);
      await new Promise((resolve) => setTimeout(resolve, 30));
      inside -= 1;
    });
    await Promise.all([work(), work(), work()]);
    assert.equal(max, 1);

    await writeFile(lockPath, 'stuck');
    const old = new Date(Date.now() - 60_000);
    await utimes(lockPath, old, old);
    let ran = false;
    await withExclusiveLock(lockPath, async () => { ran = true; });
    assert.equal(ran, true);
    await assert.rejects(stat(lockPath));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a stale lock that cannot be removed gives up at the deadline instead of spinning', {
  skip: process.platform === 'win32' || process.getuid?.() === 0,
}, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'autodev-oauth-lock-'));
  const lockDir = join(dir, 'ro');
  try {
    await mkdir(lockDir);
    const lockPath = join(lockDir, 'pending.lock');
    await writeFile(lockPath, 'someone else');
    const old = new Date(Date.now() - 60_000);
    await utimes(lockPath, old, old);
    await chmod(lockDir, 0o555);
    let ran = false;
    await assert.rejects(
      withExclusiveLock(lockPath, async () => { ran = true; }),
      /Could not store the sign-in/,
    );
    assert.equal(ran, false);
  } finally {
    await chmod(lockDir, 0o755).catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});
