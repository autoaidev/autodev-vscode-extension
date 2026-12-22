import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { createHash } from 'crypto';
import { PROJECT_GITIGNORE_ENTRIES } from 'autodev-cli/core/projectGitignore';
import {
  CODE_TTL_MS,
  CREDENTIAL_FILES,
  CREDENTIAL_IGNORE_ENTRIES,
  IDE_REDIRECT_URIS,
  MEMORY_SECRET_PREFIX,
  MemoryPendingAuth,
  OAUTH_CLIENT_ID,
  OAuthProtocolError,
  OFFICE_SECRET_PREFIX,
  PENDING_TTL_MS,
  PIXEL_OFFICE_ISSUER,
  SYNTHETICMEM_ISSUER,
  WEB_CONNECT_UNSUPPORTED,
  base64url,
  buildAuthorizeUrl,
  chmodCredentialFiles,
  chooseRedirect,
  createPkce,
  ensureCredentialGitignore,
  finishFromCallback,
  isAllowedRedirectUri,
  isTrustedRevokeEndpoint,
  isTrustedTokenEndpoint,
  issuerOrigin,
  listenForLoopbackCallback,
  loopbackRequestTargetsListener,
  officeConnectUrl,
  credentialIgnoreCovers,
  memorySecretKey,
  officeSecretKey,
  parseMemoryToken,
  parseOfficeToken,
  parseOAuthCallback,
  parseStoredMemoryToken,
  redactOAuthText,
  resolveMemoryMcpUrl,
  revokeAccessToken,
  revokeEndpoint,
  revokeRequestBody,
  runOAuthSignIn,
  serializeMemorySecret,
  shouldRevokeSyntheticMem,
  startAuth,
  tokenRequestBody,
  workspaceRootHash,
  type MemoryToken,
  type OfficeToken,
} from './oauthClient.ts';

test('PKCE S256 challenge is base64url(sha256(verifier)) and the verifier is unreserved', () => {
  const { verifier, challenge } = createPkce();
  assert.match(verifier, /^[A-Za-z0-9\-._~]{43,128}$/);
  assert.equal(challenge, base64url(createHash('sha256').update(verifier).digest()));
  assert.equal(challenge.includes('='), false);
  assert.equal(challenge.includes('+'), false);
  assert.equal(challenge.includes('/'), false);
});

test('authorize URL is the shared contract and carries no client secret', () => {
  const url = new URL(buildAuthorizeUrl({
    issuer: `${PIXEL_OFFICE_ISSUER}/ignored/path`,
    redirectUri: 'vscode://autoaidev.autoaidev/connect',
    state: 'state-1',
    codeChallenge: 'challenge-1',
    scope: 'office',
  }));
  assert.equal(url.origin, PIXEL_OFFICE_ISSUER);
  assert.equal(url.pathname, '/oauth/authorize');
  assert.equal(url.searchParams.get('response_type'), 'code');
  assert.equal(url.searchParams.get('client_id'), OAUTH_CLIENT_ID);
  assert.equal(url.searchParams.get('redirect_uri'), 'vscode://autoaidev.autoaidev/connect');
  assert.equal(url.searchParams.get('state'), 'state-1');
  assert.equal(url.searchParams.get('code_challenge'), 'challenge-1');
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(url.searchParams.get('scope'), 'office');
  assert.equal(url.searchParams.has('client_secret'), false);
});

test('redirect allow-list is exact', () => {
  for (const uri of IDE_REDIRECT_URIS) {
    assert.equal(isAllowedRedirectUri(uri), true, uri);
  }
  assert.equal(isAllowedRedirectUri('http://127.0.0.1:1/callback'), true);
  assert.equal(isAllowedRedirectUri('http://127.0.0.1:65535/callback'), true);
  assert.equal(isAllowedRedirectUri('http://127.0.0.1:80/callback'), true);
  const rejected = [
    'https://127.0.0.1:1/callback',
    'http://localhost:1/callback',
    'http://[::1]:1/callback',
    'http://127.0.0.1/callback',
    'http://127.0.0.1:1/callback/',
    'http://127.0.0.1:1/callback?x=1',
    'http://127.0.0.1:1/callback#x',
    'http://127.0.0.1:0/callback',
    'http://127.0.0.1:65536/callback',
    'http://user:pw@127.0.0.1:1/callback',
    'vscode://autoaidev.autoaidev/connect/',
    'vscode://evil.autoaidev/connect',
    'https://app.pixeloffice.org/oauth/callback',
    'autodev://connect',
  ];
  for (const uri of rejected) {
    assert.equal(isAllowedRedirectUri(uri), false, uri);
  }
});

test('known editor schemes use the editor URI, including remote; web is unsupported', () => {
  assert.deepEqual(chooseRedirect({ uriScheme: 'vscode', uiKind: 'desktop' }), {
    kind: 'ide',
    redirectUri: 'vscode://autoaidev.autoaidev/connect',
  });
  assert.equal(chooseRedirect({ uriScheme: 'cursor', uiKind: 'desktop' }).kind, 'ide');
  assert.equal(chooseRedirect({ uriScheme: 'windsurf', uiKind: 'desktop' }).kind, 'ide');
  assert.equal(chooseRedirect({ uriScheme: 'vscode-insiders', uiKind: 'desktop' }).kind, 'ide');
  assert.deepEqual(chooseRedirect({ uriScheme: 'vscode', uiKind: 'desktop', remoteName: 'ssh-remote' }), {
    kind: 'ide',
    redirectUri: 'vscode://autoaidev.autoaidev/connect',
  });
  assert.deepEqual(chooseRedirect({ uriScheme: 'vscode', uiKind: 'web' }), {
    kind: 'unsupported',
    reason: 'web',
  });
  assert.deepEqual(chooseRedirect({ uriScheme: 'theia', uiKind: 'web', remoteName: 'wsl' }), {
    kind: 'unsupported',
    reason: 'web',
  });
  assert.equal(WEB_CONNECT_UNSUPPORTED.includes('not supported'), true);
  assert.equal(WEB_CONNECT_UNSUPPORTED.toLowerCase().includes('paste'), true);
  assert.deepEqual(chooseRedirect({ uriScheme: 'theia', uiKind: 'desktop' }), { kind: 'loopback' });
});

test('issuer is https, or http only on 127.0.0.1', () => {
  assert.equal(issuerOrigin(`${PIXEL_OFFICE_ISSUER}/ignored`), PIXEL_OFFICE_ISSUER);
  assert.equal(issuerOrigin('http://127.0.0.1:8787/oauth'), 'http://127.0.0.1:8787');
  assert.throws(() => issuerOrigin('http://office.example'), /https/);
  assert.throws(() => issuerOrigin('https://user:pw@app.pixeloffice.org'), /username/);
  assert.throws(() => issuerOrigin('javascript:alert(1)'), /https/);
});

test('loopback request must target the bound 127.0.0.1 port', () => {
  assert.equal(loopbackRequestTargetsListener({
    hostHeader: '127.0.0.1:80', rawUrl: '/callback?code=a&state=b', boundPort: 80,
  }), true);
  assert.equal(loopbackRequestTargetsListener({
    hostHeader: '127.0.0.1', rawUrl: '/callback', boundPort: 80,
  }), true);
  assert.equal(loopbackRequestTargetsListener({
    hostHeader: '127.0.0.1:9', rawUrl: '/callback?state=b', boundPort: 9,
  }), true);
  const rejected = [
    { hostHeader: '127.0.0.1:1', rawUrl: '/callback', boundPort: 9 },
    { hostHeader: '127.0.0.1:9.evil.test', rawUrl: '/callback', boundPort: 9 },
    { hostHeader: '127.0.0.1:9', rawUrl: '//evil.example/callback', boundPort: 9 },
    { hostHeader: '127.0.0.1:9', rawUrl: 'http://evil.example/callback', boundPort: 9 },
    { hostHeader: '127.0.0.1', rawUrl: '/callback', boundPort: 9 },
  ];
  for (const args of rejected) {
    assert.equal(loopbackRequestTargetsListener(args), false, JSON.stringify(args));
  }
});

test('token endpoint trust is https or loopback, path /oauth/token only', () => {
  assert.equal(isTrustedTokenEndpoint('https://app.pixeloffice.org/oauth/token'), true);
  assert.equal(isTrustedTokenEndpoint('http://127.0.0.1:9/oauth/token'), true);
  assert.equal(isTrustedTokenEndpoint('http://office.example/oauth/token'), false);
  assert.equal(isTrustedTokenEndpoint('https://app.pixeloffice.org/oauth/token?x=1'), false);
  assert.equal(isTrustedTokenEndpoint('https://user:pw@app.pixeloffice.org/oauth/token'), false);
  assert.equal(isTrustedTokenEndpoint('https://app.pixeloffice.org/oauth/token/extra'), false);
});

test('token request is form-encoded and has no client secret', () => {
  const body = new URLSearchParams(tokenRequestBody({
    code: 'code-1',
    codeVerifier: 'verifier-1',
    redirectUri: 'http://127.0.0.1:9/callback',
  }));
  assert.equal(body.get('grant_type'), 'authorization_code');
  assert.equal(body.get('code'), 'code-1');
  assert.equal(body.get('code_verifier'), 'verifier-1');
  assert.equal(body.get('redirect_uri'), 'http://127.0.0.1:9/callback');
  assert.equal(body.get('client_id'), 'autodev-vscode');
  assert.equal(body.has('client_secret'), false);
});

test('pending auth is single use and dies after the client wait window', () => {
  const pending = new MemoryPendingAuth();
  const started = startAuth({
    scope: 'memory',
    issuer: SYNTHETICMEM_ISSUER,
    redirectUri: 'cursor://autoaidev.autoaidev/connect',
    now: 1_000,
    pkce: { verifier: 'v', challenge: 'c' },
    state: 's',
  });
  pending.put(started);
  assert.equal(pending.take('s', 1_000 + PENDING_TTL_MS - 1)?.codeVerifier, 'v');
  assert.equal(pending.take('s', 1_000), undefined);

  pending.put({ ...started, createdAt: 1_000 });
  assert.equal(pending.take('s', 1_000 + PENDING_TTL_MS), undefined);

  pending.put({ ...started, createdAt: 1_000 });
  assert.equal(pending.take('s', 1_000 + PENDING_TTL_MS + 1), undefined);
  assert.ok(CODE_TTL_MS < PENDING_TTL_MS);
});

test('this client refuses the desktop account scope', () => {
  assert.throws(
    () => startAuth({
      scope: 'account' as 'office',
      issuer: PIXEL_OFFICE_ISSUER,
      redirectUri: 'vscode://autoaidev.autoaidev/connect',
    }),
    (err: unknown) => err instanceof OAuthProtocolError && /office or memory/.test((err as Error).message),
  );
});

test('office connect URL keeps the server string when the token already matches', () => {
  const ws = 'wss://app.pixeloffice.org/ws?token=agent-key&endpoint=ada';
  const token: OfficeToken = {
    access_token: 'agent-key',
    token_type: 'Bearer',
    office: { slug: 'hq', name: 'HQ' },
    agent: { slug: 'ada', name: 'Ada' },
    api_url: 'https://app.pixeloffice.org',
    ws_url: ws,
  };
  assert.equal(officeConnectUrl(token), ws);
  const duplicate = officeConnectUrl({ ...token, ws_url: 'wss://app.pixeloffice.org/ws?token=agent-key&token=other&endpoint=ada' });
  assert.deepEqual(new URL(duplicate).searchParams.getAll('token'), ['agent-key']);
  assert.throws(
    () => officeConnectUrl({ ...token, ws_url: 'ws://app.pixeloffice.org/ws?token=agent-key&endpoint=ada' }),
    /wss/,
  );
  const rewritten = officeConnectUrl({ ...token, access_token: 'other-key', ws_url: 'wss://app.pixeloffice.org/ws?endpoint=ada' });
  const parsed = new URL(rewritten);
  assert.equal(parsed.searchParams.get('token'), 'other-key');
  assert.equal(parsed.searchParams.get('endpoint'), 'ada');
  assert.equal(parsed.protocol, 'wss:');
});

test('office token parser requires the contract fields', () => {
  const good = parseOfficeToken({
    access_token: 'k',
    token_type: 'bearer',
    office: { slug: 'hq', name: 'HQ' },
    agent: { slug: 'ada', name: 'Ada' },
    api_url: 'https://app.pixeloffice.org',
    ws_url: 'wss://app.pixeloffice.org/ws?token=k&endpoint=ada',
  });
  assert.equal(good.token_type, 'Bearer');
  assert.equal(good.office.slug, 'hq');
  assert.throws(() => parseOfficeToken({ access_token: 'k', token_type: 'Bearer' }), OAuthProtocolError);
  assert.throws(
    () => parseOfficeToken({
      access_token: 'k',
      token_type: 'mac',
      office: { slug: 'hq', name: 'HQ' },
      agent: { slug: 'ada', name: 'Ada' },
      api_url: 'https://app.pixeloffice.org',
      ws_url: 'wss://app.pixeloffice.org/ws',
    }),
    /Bearer/,
  );
});

test('memory token parser reads agent id and name and mcp_url', () => {
  const parsed = parseMemoryToken({
    access_token: 'agt_demo',
    token_type: 'Bearer',
    mcp_url: 'https://syntheticmem.com/api/mcp',
    agent: { id: '42', name: 'Ada' },
    api_url: 'https://syntheticmem.com',
    memory: { slug: 'ignored', name: 'Ignored' },
  });
  assert.equal(parsed.access_token, 'agt_demo');
  assert.equal(parsed.mcp_url, 'https://syntheticmem.com/api/mcp');
  assert.equal(parsed.agent.id, '42');
  assert.equal(parsed.agent.name, 'Ada');
  assert.equal('memory' in parsed, false);
  assert.equal('api_url' in parsed, false);
  const numeric = parseMemoryToken({
    access_token: 'agt_demo',
    token_type: 'Bearer',
    agent: { id: 7, name: 'Ada' },
    mcp_url: 'https://syntheticmem.com/api/mcp',
  });
  assert.equal(numeric.agent.id, '7');
  assert.equal(resolveMemoryMcpUrl(parsed, SYNTHETICMEM_ISSUER), 'https://syntheticmem.com/api/mcp');
  const foreign: MemoryToken = { ...parsed, mcp_url: 'http://169.254.169.254/latest' };
  assert.throws(() => resolveMemoryMcpUrl(foreign, SYNTHETICMEM_ISSUER), /does not match/);
  assert.throws(() => parseMemoryToken({
    access_token: 'agt_demo',
    token_type: 'Bearer',
    memory: { slug: 'ada', name: 'Ada' },
  }), /agent/);
  assert.throws(() => parseMemoryToken({
    access_token: 'agt_demo',
    token_type: 'Bearer',
    agent: { id: 'ada', name: 'Ada' },
  }), /mcp_url/);
  const stored = parseStoredMemoryToken(serializeMemorySecret(parsed, SYNTHETICMEM_ISSUER));
  assert.equal(stored?.accessToken, 'agt_demo');
  assert.equal(stored?.issuer, SYNTHETICMEM_ISSUER);
  assert.equal(stored?.agentId, '42');
  const rootA = path.resolve('/tmp/autodev-ws-a');
  const rootB = path.resolve('/tmp/autodev-ws-b');
  assert.equal(OFFICE_SECRET_PREFIX, 'autodev.office:');
  assert.equal(MEMORY_SECRET_PREFIX, 'autodev.syntheticmem:');
  assert.equal(officeSecretKey(rootA), `${OFFICE_SECRET_PREFIX}${createHash('sha256').update(rootA).digest('hex')}`);
  assert.equal(memorySecretKey(rootA), `${MEMORY_SECRET_PREFIX}${workspaceRootHash(rootA)}`);
  assert.notEqual(officeSecretKey(rootA), officeSecretKey(rootB));
  assert.notEqual(memorySecretKey(rootA), memorySecretKey(rootB));
  assert.equal(officeSecretKey(`${rootA}/`), officeSecretKey(rootA));
  assert.equal(shouldRevokeSyntheticMem('agt_own', 'agt_own'), true);
  assert.equal(shouldRevokeSyntheticMem('agt_own', 'agt_pasted'), false);
  assert.equal(shouldRevokeSyntheticMem(undefined, 'agt_pasted'), false);
  assert.equal(shouldRevokeSyntheticMem('agt_own', undefined), false);
  assert.equal(shouldRevokeSyntheticMem('agt_own', ''), false);
});

test('memory token error field is an OAuth error, not a connection', () => {
  assert.throws(
    () => parseMemoryToken({ error: 'invalid_grant', error_description: 'code used', token_type: 'Bearer', access_token: 'x' }),
    (err: unknown) => err instanceof OAuthProtocolError && (err as OAuthProtocolError).oauthError === 'invalid_grant',
  );
});

test('callback parser and redaction do not keep secrets in the message', () => {
  const parsed = parseOAuthCallback('?code=abc&state=s&error_description=no');
  assert.equal(parsed.code, 'abc');
  assert.equal(parsed.state, 's');
  const denied = parseOAuthCallback('error=access_denied&state=s');
  assert.equal(denied.error, 'access_denied');
  const redacted = redactOAuthText('failed wss://host/ws?token=secret code=abc');
  assert.equal(redacted.includes('secret'), false);
  assert.equal(redacted.includes('abc'), false);
});

function rawGet(port: number, path: string, host: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path,
      method: 'GET',
      headers: { Host: host },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('loopback callback is 127.0.0.1 only and the page does not echo the code', async () => {
  const loop = await listenForLoopbackCallback();
  try {
    assert.match(loop.redirectUri, /^http:\/\/127\.0\.0\.1:\d+\/callback$/);
    const missing = await fetch(`http://127.0.0.1:${loop.port}/nope`);
    assert.equal(missing.status, 404);
    const before = await fetch(`${loop.redirectUri}?code=early&state=st`);
    assert.equal(before.status, 404);
    const spoofed = await rawGet(loop.port, '/callback?code=x&state=st', '127.0.0.1:1');
    assert.equal(spoofed.status, 400);
    const dotted = await rawGet(loop.port, '/callback?code=x&state=st', `127.0.0.1:${loop.port}.evil.test`);
    assert.equal(dotted.status, 400);
    const foreign = await rawGet(loop.port, `//evil.example/callback?code=x&state=st`, `127.0.0.1:${loop.port}`);
    assert.equal(foreign.status, 400);
    loop.expect('st');
    const waiting = loop.wait();
    const ok = await fetch(`${loop.redirectUri}?code=super-secret-code&state=st`);
    const html = await ok.text();
    assert.equal(ok.status, 200);
    assert.equal(html.includes('super-secret-code'), false);
    assert.equal(html.includes('signed in'), false);
    assert.match(html, /Return to AutoDev/);
    const callback = await waiting;
    assert.equal(callback.code, 'super-secret-code');
    assert.equal(callback.state, 'st');
    const again = await fetch(`${loop.redirectUri}?code=second&state=st`);
    assert.equal(again.status, 404);
  } finally {
    await loop.close();
  }
});

function listenTokenServer(onBody: (body: string, res: http.ServerResponse) => void): Promise<{ origin: string; close: () => Promise<void> }> {
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) { chunks.push(chunk as Buffer); }
    onBody(Buffer.concat(chunks).toString('utf8'), res);
  });
  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('token server did not bind'));
        return;
      }
      resolve({
        origin: `http://127.0.0.1:${address.port}`,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

test('full office sign-in exchanges PKCE once and ignores a replay', async () => {
  let challenge = '';
  let posts = 0;
  const tokenServer = await listenTokenServer((body, res) => {
    posts += 1;
    const params = new URLSearchParams(body);
    const verifier = params.get('code_verifier') ?? '';
    const got = base64url(createHash('sha256').update(verifier).digest());
    const ok = !params.has('client_secret')
      && params.get('grant_type') === 'authorization_code'
      && params.get('client_id') === 'autodev-vscode'
      && params.get('code') === 'good-code'
      && got === challenge
      && params.get('redirect_uri')?.startsWith('http://127.0.0.1:')
      && params.get('redirect_uri')?.endsWith('/callback');
    res.writeHead(ok ? 200 : 400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(ok ? {
      access_token: 'agent-key-1',
      token_type: 'Bearer',
      office: { slug: 'hq', name: 'HQ' },
      agent: { slug: 'ada', name: 'Ada' },
      api_url: 'https://app.pixeloffice.org',
      ws_url: 'wss://app.pixeloffice.org/ws?token=agent-key-1&endpoint=ada',
    } : { error: 'invalid_grant', error_description: 'pkce' }));
  });
  const loop = await listenForLoopbackCallback();
  const pending = new MemoryPendingAuth();
  try {
    const result = await runOAuthSignIn({
      scope: 'office',
      issuer: tokenServer.origin,
      redirectUri: loop.redirectUri,
      pending,
      signal: AbortSignal.timeout(5000),
      now: () => 5_000,
      armWaiter: (state, signal) => {
        loop.expect(state);
        return loop.wait(signal);
      },
      open: async (authorizeUrl) => {
        const url = new URL(authorizeUrl);
        assert.equal(url.searchParams.get('client_id'), 'autodev-vscode');
        assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
        assert.equal(url.searchParams.get('scope'), 'office');
        assert.equal(url.searchParams.has('client_secret'), false);
        assert.equal(url.searchParams.get('redirect_uri'), loop.redirectUri);
        challenge = url.searchParams.get('code_challenge') ?? '';
        const state = url.searchParams.get('state') ?? '';
        const ignored = await fetch(`${loop.redirectUri}?code=evil&state=nope`);
        assert.equal(ignored.status, 400);
        const response = await fetch(`${loop.redirectUri}?code=good-code&state=${encodeURIComponent(state)}`);
        assert.equal(response.status, 200);
      },
    });
    assert.equal(result.scope, 'office');
    if (result.scope !== 'office') { return; }
    assert.equal(result.office.access_token, 'agent-key-1');
    assert.equal(result.office.agent.slug, 'ada');
    assert.equal(posts, 1);
    await assert.rejects(
      () => finishFromCallback({
        pending,
        expectedState: 'nope',
        callback: { code: 'good-code', state: 'nope' },
        now: 5_000,
      }),
      OAuthProtocolError,
    );
    assert.equal(posts, 1);
  } finally {
    await loop.close();
    await tokenServer.close();
  }
});

test('access_denied does not call the token endpoint', async () => {
  let posts = 0;
  const tokenServer = await listenTokenServer((_body, res) => {
    posts += 1;
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end('{}');
  });
  const loop = await listenForLoopbackCallback();
  try {
    await assert.rejects(
      () => runOAuthSignIn({
        scope: 'memory',
        issuer: tokenServer.origin,
        redirectUri: loop.redirectUri,
        pending: new MemoryPendingAuth(),
        signal: AbortSignal.timeout(5000),
        now: () => 1,
        armWaiter: (state, signal) => {
          loop.expect(state);
          return loop.wait(signal);
        },
        open: async (authorizeUrl) => {
          const state = new URL(authorizeUrl).searchParams.get('state') ?? '';
          const response = await fetch(`${loop.redirectUri}?error=access_denied&state=${encodeURIComponent(state)}`);
          assert.equal(response.status, 200);
          const html = await response.text();
          assert.equal(html.includes('cancelled'), true);
        },
      }),
      (err: unknown) => err instanceof OAuthProtocolError && err.oauthError === 'access_denied',
    );
    assert.equal(posts, 0);
  } finally {
    await loop.close();
    await tokenServer.close();
  }
});

test('memory sign-in returns the bearer key', async () => {
  let challenge = '';
  const tokenServer = await listenTokenServer((body, res) => {
    const params = new URLSearchParams(body);
    const got = base64url(createHash('sha256').update(params.get('code_verifier') ?? '').digest());
    const ok = got === challenge && params.get('client_id') === 'autodev-vscode' && !params.has('client_secret');
    res.writeHead(ok ? 200 : 400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(ok ? {
      access_token: 'agt_permanent',
      token_type: 'Bearer',
      agent: { id: 9, name: 'Ada memory' },
      mcp_url: 'https://syntheticmem.com/api/mcp',
    } : { error: 'invalid_grant' }));
  });
  const loop = await listenForLoopbackCallback();
  try {
    const result = await runOAuthSignIn({
      scope: 'memory',
      issuer: `${tokenServer.origin}/oauth`,
      redirectUri: loop.redirectUri,
      pending: new MemoryPendingAuth(),
      signal: AbortSignal.timeout(5000),
      armWaiter: (state, signal) => {
        loop.expect(state);
        return loop.wait(signal).then((callback) => {
          if (callback.state !== state) { throw new OAuthProtocolError('state'); }
          return callback;
        });
      },
      open: async (authorizeUrl) => {
        const url = new URL(authorizeUrl);
        assert.equal(url.pathname, '/oauth/authorize');
        assert.equal(url.searchParams.get('scope'), 'memory');
        challenge = url.searchParams.get('code_challenge') ?? '';
        const state = url.searchParams.get('state') ?? '';
        await fetch(`${loop.redirectUri}?code=mem-code&state=${encodeURIComponent(state)}`);
      },
    });
    assert.equal(result.scope, 'memory');
    if (result.scope !== 'memory') { return; }
    assert.equal(result.memory.access_token, 'agt_permanent');
    assert.equal(result.memory.mcp_url, 'https://syntheticmem.com/api/mcp');
    assert.equal(result.memory.agent.id, '9');
    assert.equal(result.memory.agent.name, 'Ada memory');
  } finally {
    await loop.close();
    await tokenServer.close();
  }
});

test('a failure while opening the browser does not leave the loopback waiter unhandled', async () => {
  const loop = await listenForLoopbackCallback();
  const unhandled: unknown[] = [];
  const onUnhandled = (err: unknown): void => { unhandled.push(err); };
  process.on('unhandledRejection', onUnhandled);
  try {
    await assert.rejects(
      () => runOAuthSignIn({
        scope: 'office',
        issuer: PIXEL_OFFICE_ISSUER,
        redirectUri: loop.redirectUri,
        pending: new MemoryPendingAuth(),
        signal: AbortSignal.timeout(5000),
        armWaiter: (state, signal) => {
          loop.expect(state);
          return loop.wait(signal);
        },
        open: async () => { throw new OAuthProtocolError('Could not open the browser for sign-in.'); },
      }),
      /browser/,
    );
    await loop.close();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(unhandled.length, 0);
  } finally {
    process.off('unhandledRejection', onUnhandled);
    await loop.close();
  }
});

test('revoke posts the SyntheticMem token and client id and does not keep the token in errors', async () => {
  const body = new URLSearchParams(revokeRequestBody({ token: 'agt_secret' }));
  assert.equal(body.get('token'), 'agt_secret');
  assert.equal(body.get('client_id'), 'autodev-vscode');
  assert.equal(body.has('client_secret'), false);
  assert.equal(revokeEndpoint(SYNTHETICMEM_ISSUER), 'https://syntheticmem.com/oauth/revoke');
  assert.equal(isTrustedRevokeEndpoint('https://syntheticmem.com/oauth/revoke'), true);
  assert.equal(isTrustedRevokeEndpoint('https://syntheticmem.com/oauth/token'), false);
  assert.equal(isTrustedRevokeEndpoint('http://evil.example/oauth/revoke'), false);

  let seen = '';
  const server = await listenTokenServer((posted, res) => {
    seen = posted;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{}');
  });
  try {
    await revokeAccessToken({ issuer: server.origin, token: 'agt_secret' });
    const params = new URLSearchParams(seen);
    assert.equal(params.get('token'), 'agt_secret');
    assert.equal(params.get('client_id'), 'autodev-vscode');
  } finally {
    await server.close();
  }

  const failing = await listenTokenServer((_posted, res) => {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'invalid_client', error_description: 'agt_secret leaked' }));
  });
  try {
    await assert.rejects(
      () => revokeAccessToken({ issuer: failing.origin, token: 'agt_secret' }),
      (err: unknown) => err instanceof OAuthProtocolError
        && !String((err as Error).message).includes('agt_secret'),
    );
  } finally {
    await failing.close();
  }
});

test('credential copies are git-ignored and mode 0600', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'autodev-oauth-'));
  try {
    const settingsDir = path.join(root, '.autodev');
    fs.mkdirSync(settingsDir, { recursive: true });
    const settings = path.join(settingsDir, 'settings.json');
    fs.writeFileSync(settings, '{"wsUrl":"wss://example/ws?token=secret"}\n', { mode: 0o644 });
    const mcp = path.join(root, '.mcp.json');
    fs.writeFileSync(mcp, '{"mcpServers":{}}\n', { mode: 0o644 });
    const grok = path.join(root, '.grok', 'config.toml');
    fs.mkdirSync(path.dirname(grok), { recursive: true });
    fs.writeFileSync(grok, 'bearer = "hidden"\n', { mode: 0o644 });
    const added = ensureCredentialGitignore(root);
    assert.ok(added.includes('.autodev/'));
    assert.ok(added.includes('.mcp.json'));
    assert.ok(added.includes('.grok/'));
    assert.deepEqual(ensureCredentialGitignore(root), []);
    const ignore = fs.readFileSync(path.join(root, '.gitignore'), 'utf8');
    assert.match(ignore, /^\.autodev\/$/m);
    assert.match(ignore, /^\.mcp\.json$/m);
    assert.match(ignore, /^\.grok\/$/m);
    chmodCredentialFiles(root);
    assert.equal(fs.statSync(settings).mode & 0o777, 0o600);
    assert.equal(fs.statSync(mcp).mode & 0o777, 0o600);
    assert.equal(fs.statSync(grok).mode & 0o777, 0o600);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('credential ignore list is the CLI projectGitignore list and covers every mcp add bearer file', () => {
  assert.equal(CREDENTIAL_IGNORE_ENTRIES, PROJECT_GITIGNORE_ENTRIES);
  // Files `autodev mcp add` can write a bearer into. Source:
  // autodev-cli src/commands/mcp.ts (`add` → sync) and
  // src/configManager.ts ConfigManager.syncProjectMcpServers, plus
  // src/core/projectMcp.ts saveProjectUserMcp (.autodev/mcp-disabled.json).
  const mcpAddBearerFiles = [
    '.mcp.json',
    '.autodev/mcp-disabled.json',
    '.vscode/mcp.json',
    'opencode.json',
    '.autodev/copilot-mcp.json',
    '.grok/config.toml',
    '.claude/settings.json',
    '.claude/settings.local.json',
  ];
  for (const file of mcpAddBearerFiles) {
    assert.equal(credentialIgnoreCovers(file), true, `${file} is not covered by the CLI gitignore list`);
  }
  for (const file of CREDENTIAL_FILES) {
    assert.equal(credentialIgnoreCovers(file), true, `${file} is chmod'd but not git-ignored`);
  }
  assert.equal(credentialIgnoreCovers('.grok/config.toml'), true);
});

test('redactOAuthText keeps main\'s guarantees', () => {
  const v = 'Zx9' + 'q'.repeat(30);
  for (const s of [`code_verifier=${v}`, `refresh_token=${v}`, `access_token: ${v}`, `token=${v}`, `wss://o/ws?t=${v}&endpoint=x`, `a&code_verifier=${v}`]) {
    assert.equal(redactOAuthText(s).includes(v), false, s);
  }
  assert.equal(redactOAuthText('npx task-master-ai in /x/desk-booking'), 'npx task-master-ai in /x/desk-booking');
});
