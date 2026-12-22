import './oauthTestHome.ts';
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { randomBytes } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { applyWsUrl } from 'autodev-cli/connect';
import { remoteCatalogEntry, remoteServerSpec } from 'autodev-cli/core/mcpCatalog';
import { saveProjectUserMcp } from 'autodev-cli/core/projectMcp';
import {
  memorySecretKey,
  officeSecretKey,
  OFFICE_SLUG_STATE_KEY,
  serializeMemorySecret,
  serializeOfficeSecret,
  type OfficeToken,
  type StoredOfficeToken,
} from './oauthClient.ts';
import type { OAuthWorkspaceContext } from './oauthWorkspace.ts';
import {
  classifyLoopLog,
  collectMemorySources,
  collectOfficeSources,
  demoMarkerFor,
  detectOfficeFolder,
  findCharacterFolder,
  maskToken,
  MEMORY_DEMO_STATE_KEY,
  resolveMemoryConnection,
  resolveOfficeConnection,
  type OfficeSources,
} from './connectionState.ts';

// Tokens are random per run and compared with `=== … , true` so a failure
// never prints one.
function token(): string {
  return `agt_${randomBytes(18).toString('hex')}`;
}

function wsUrl(host: string, key: string, endpoint: string): string {
  return `wss://${host}/ws?token=${key}&endpoint=${endpoint}`;
}

function stored(key: string, slug: string, extra: Partial<StoredOfficeToken> = {}): StoredOfficeToken {
  return {
    accessToken: key,
    issuer: 'https://app.pixeloffice.org',
    slug,
    connectUrl: wsUrl('app.pixeloffice.org', key, `${slug}-bob`),
    officeName: 'Acme HQ',
    agentSlug: `${slug}-bob`,
    agentName: 'Bob',
    ...extra,
  };
}

function sources(over: Partial<OfficeSources> = {}): OfficeSources {
  return {
    settings: {},
    attached: false,
    loopState: 'idle',
    selfPid: 1000,
    now: 1_000_000,
    ...over,
  };
}

function assertNoToken(value: unknown, key: string): void {
  assert.equal(JSON.stringify(value).includes(key), false, 'a token leaked into the connection state');
}

function context(): OAuthWorkspaceContext & { secretsMap: Map<string, string>; state: Map<string, unknown> } {
  const secretsMap = new Map<string, string>();
  const state = new Map<string, unknown>();
  return {
    secretsMap,
    state,
    secrets: {
      get: (k) => Promise.resolve(secretsMap.get(k)),
      store: (k, v) => { secretsMap.set(k, v); return Promise.resolve(); },
      delete: (k) => { secretsMap.delete(k); return Promise.resolve(); },
    },
    workspaceState: {
      get: <T>(k: string) => state.get(k) as T | undefined,
      update: (k, v) => { if (v === undefined) { state.delete(k); } else { state.set(k, v); } return Promise.resolve(); },
    },
  };
}

const tmpDirs: string[] = [];
function tmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
test.after(() => { for (const dir of tmpDirs) { fs.rmSync(dir, { recursive: true, force: true }); } });

// ── helpers ────────────────────────────────────────────────────────────────

test('maskToken shows the prefix and last 4 at most', () => {
  const key = 'agt_0123456789abcdef9f2c';
  assert.equal(maskToken(key), 'agt_…9f2c');
  assert.equal(maskToken('pat_short'), 'pat_••••');
  assert.equal(maskToken('0123456789abcdefXYZW'), '…XYZW');
  assert.equal(maskToken(''), undefined);
  assert.equal(maskToken(undefined), undefined);
});

test('classifyLoopLog reads the WebSocketPoller lines', () => {
  assert.equal(classifyLoopLog('WS connecting → wss://app.pixeloffice.org/ws (slug: bob)'), 'connecting');
  assert.equal(classifyLoopLog('WS connected → app.pixeloffice.org:443 (slug: bob)'), 'online');
  assert.equal(classifyLoopLog('WS disconnected from app.pixeloffice.org:443 — reconnecting'), 'connecting');
  assert.equal(classifyLoopLog('WS error (app.pixeloffice.org:443): ECONNRESET — reconnecting in 5000ms'), 'connecting');
  assert.equal(classifyLoopLog('WS upgrade rejected by app.pixeloffice.org:443: "HTTP/1.1 401" — reconnecting in 5000ms'), 'connecting');
  assert.equal(classifyLoopLog('WS agent_removed — this character was removed from the office (deleted); not reconnecting.'), 'removed');
  assert.equal(classifyLoopLog('WS loaded 3 seen delivery id(s) from disk'), undefined);
  assert.equal(classifyLoopLog('Dispatching task: write tests'), undefined);
});

// ── sources, one at a time ─────────────────────────────────────────────────

test('nothing bound: not connected', () => {
  const conn = resolveOfficeConnection(sources());
  assert.equal(conn.connected, false);
  assert.equal(conn.statusLabel, 'Not connected');
  assert.equal(conn.canDisconnect, false);
});

test('settings.json wsUrl (autodev connect, pasted invite)', () => {
  const key = token();
  const conn = resolveOfficeConnection(sources({ settings: { wsUrl: wsUrl('office.example:8443', key, 'bob') } }));
  assert.equal(conn.connected, true);
  assert.equal(conn.source, 'settings');
  assert.equal(conn.setup, 'folder');
  assert.equal(conn.host, 'office.example:8443');
  assert.equal(conn.agentSlug, 'bob');
  assert.equal(conn.tokenHint, maskToken(key));
  assert.equal(conn.officeUrl, 'https://office.example:8443/');
  assert.equal(conn.selfHosted, true);
  assert.equal(conn.status, 'offline');
  assert.equal(conn.statusHint, 'Press Start agent to go online.');
  assert.equal(conn.canDisconnect, true);
  assertNoToken(conn, key);
});

test('settings.json legacy fields without wsUrl', () => {
  const key = token();
  const conn = resolveOfficeConnection(sources({
    settings: { serverBaseUrl: 'wss://app.pixeloffice.org/ws', serverApiKey: key, webhookSlug: 'bob' },
  }));
  assert.equal(conn.connected, true);
  assert.equal(conn.host, 'app.pixeloffice.org');
  assert.equal(conn.selfHosted, false);
});

test('settings.json without a token is not a binding (the loop would not connect)', () => {
  assert.equal(resolveOfficeConnection(sources({ settings: { wsUrl: 'wss://app.pixeloffice.org/ws?endpoint=bob' } })).connected, false);
  assert.equal(resolveOfficeConnection(sources({ settings: { serverBaseUrl: 'wss://x/ws', serverApiKey: 'k' } })).connected, false);
});

test('OAuth secret with this workspace slug', () => {
  const key = token();
  const conn = resolveOfficeConnection(sources({ oauth: stored(key, 'acme'), oauthSlug: 'acme' }));
  assert.equal(conn.connected, true);
  assert.equal(conn.source, 'sign-in');
  assert.equal(conn.officeName, 'Acme HQ');
  assert.equal(conn.officeSlug, 'acme');
  assert.equal(conn.agentName, 'Bob');
  assert.equal(conn.agentSlug, 'acme-bob');
  assert.equal(conn.officeUrl, 'https://app.pixeloffice.org/office/acme');
  assert.equal(conn.note, undefined);
  assertNoToken(conn, key);
});

test('OAuth secret whose slug is not this workspace is ignored (injectOfficeTokenFromSecret skips it)', () => {
  const key = token();
  assert.equal(resolveOfficeConnection(sources({ oauth: stored(key, 'acme'), oauthSlug: 'other' })).connected, false);
  assert.equal(resolveOfficeConnection(sources({ oauth: stored(key, 'acme') })).connected, false);
});

test('OAuth and a different settings.json: the sign-in wins, as at the next Start', () => {
  const signedIn = token();
  const pasted = token();
  const conn = resolveOfficeConnection(sources({
    settings: { wsUrl: wsUrl('app.pixeloffice.org', pasted, 'alice') },
    oauth: stored(signedIn, 'acme'),
    oauthSlug: 'acme',
  }));
  assert.equal(conn.source, 'sign-in');
  assert.equal(conn.agentSlug, 'acme-bob');
  assert.equal(conn.tokenHint, maskToken(signedIn));
  assert.match(conn.note ?? '', /replaces it when the agent starts/);
  assertNoToken(conn, signedIn);
  assertNoToken(conn, pasted);
});

test('OAuth and the same settings.json (what Connect writes): no conflict note', () => {
  const key = token();
  const oauth = stored(key, 'acme');
  const conn = resolveOfficeConnection(sources({ settings: { wsUrl: oauth.connectUrl }, oauth, oauthSlug: 'acme' }));
  assert.equal(conn.source, 'sign-in');
  assert.equal(conn.note, undefined);
});

test('settings.json names from an old OAuth record are still shown when the key matches', () => {
  const key = token();
  const oauth = stored(key, 'acme');
  // Slug cleared from workspaceState: the secret is not applied, but it describes the same key.
  const conn = resolveOfficeConnection(sources({ settings: { wsUrl: oauth.connectUrl }, oauth }));
  assert.equal(conn.source, 'settings');
  assert.equal(conn.officeName, 'Acme HQ');
});

test('attached folder: settings.json wins over OAuth (the app runs the loop), managed, no disconnect', () => {
  const signedIn = token();
  const appKey = token();
  const conn = resolveOfficeConnection(sources({
    attached: true,
    settings: { wsUrl: wsUrl('app.pixeloffice.org', appKey, 'carol') },
    oauth: stored(signedIn, 'acme'),
    oauthSlug: 'acme',
    character: { officeSlug: 'acme', agentId: '42', agentSlug: 'carol', name: 'Carol', mode: 'loop' },
  }));
  assert.equal(conn.source, 'settings');
  assert.equal(conn.setup, 'attached');
  assert.equal(conn.managed, true);
  assert.equal(conn.canDisconnect, false);
  assert.equal(conn.agentName, 'Carol');
  assert.equal(conn.officeSlug, 'acme');
  assert.equal(conn.officeUrl, 'https://app.pixeloffice.org/office/acme');
  assert.equal(conn.tokenHint, maskToken(appKey));
  assert.equal(conn.statusHint, 'Start this character from the AutoDev app.');
  assert.match(conn.note ?? '', /AutoDev app/);
});

test('character-folders entry for another agent does not lend its name', () => {
  const key = token();
  const conn = resolveOfficeConnection(sources({
    attached: true,
    settings: { wsUrl: wsUrl('app.pixeloffice.org', key, 'dave') },
    character: { officeSlug: 'acme', agentId: '42', agentSlug: 'carol', name: 'Carol', mode: 'loop' },
  }));
  assert.equal(conn.agentName, undefined);
  assert.equal(conn.agentSlug, 'dave');
});

test('own-session character (character-folders mode session) without a binding', () => {
  const conn = resolveOfficeConnection(sources({
    attached: true,
    character: { officeSlug: 'acme', agentId: '7', agentSlug: 'erin', name: 'Erin', mode: 'session' },
  }));
  assert.equal(conn.connected, true);
  assert.equal(conn.setup, 'session');
  assert.equal(conn.status, 'unknown');
  assert.equal(conn.agentName, 'Erin');
  assert.equal(conn.canDisconnect, false);
  assert.equal(conn.officeUrl, undefined);
});

test('office character folder (autodev office / the app)', () => {
  const key = token();
  const conn = resolveOfficeConnection(sources({
    settings: { wsUrl: wsUrl('app.pixeloffice.org', key, 'frank') },
    officeFolder: { officeSlug: 'acme' },
  }));
  assert.equal(conn.setup, 'office-folder');
  assert.equal(conn.managed, true);
  assert.equal(conn.officeSlug, 'acme');
  assert.equal(conn.canDisconnect, false);
});

// ── live state ─────────────────────────────────────────────────────────────

test('live status follows this window\'s loop and its WebSocket lines', () => {
  const key = token();
  const settings = { wsUrl: wsUrl('app.pixeloffice.org', key, 'bob') };
  assert.equal(resolveOfficeConnection(sources({ settings, loopState: 'running' })).status, 'connecting');
  assert.equal(resolveOfficeConnection(sources({ settings, loopState: 'running', ws: 'connecting' })).statusLabel, 'Connecting…');
  const online = resolveOfficeConnection(sources({ settings, loopState: 'running', ws: 'online' }));
  assert.equal(online.status, 'online');
  assert.equal(online.statusHint, undefined);
  assert.equal(resolveOfficeConnection(sources({ settings, loopState: 'paused', ws: 'online' })).status, 'online');
  assert.equal(resolveOfficeConnection(sources({ settings, loopState: 'stopping', ws: 'online' })).statusLabel, 'Going offline…');
  const removed = resolveOfficeConnection(sources({ settings, loopState: 'idle', ws: 'removed' }));
  assert.equal(removed.status, 'offline');
  assert.equal(removed.statusLabel, 'Removed');
});

test('HTTP polling binding counts as online while the loop runs', () => {
  const conn = resolveOfficeConnection(sources({
    settings: { serverBaseUrl: 'https://office.example', serverApiKey: token(), webhookSlug: 'bob' },
    loopState: 'running',
  }));
  assert.equal(conn.status, 'online');
});

test('presence lock: another live process online, stale or dead or own or other agent is not', () => {
  const settings = { wsUrl: wsUrl('app.pixeloffice.org', token(), 'bob') };
  const now = 5_000_000;
  const live = resolveOfficeConnection(sources({ settings, now, presence: { pid: 4242, slug: 'bob', ts: now - 10_000, alive: true } }));
  assert.equal(live.status, 'online');
  assert.match(live.statusHint ?? '', /another AutoDev window/);
  assert.equal(resolveOfficeConnection(sources({ settings, now, presence: { pid: 4242, slug: 'bob', ts: now - 95_000, alive: true } })).status, 'offline');
  assert.equal(resolveOfficeConnection(sources({ settings, now, presence: { pid: 4242, slug: 'bob', ts: now, alive: false } })).status, 'offline');
  assert.equal(resolveOfficeConnection(sources({ settings, now, selfPid: 4242, presence: { pid: 4242, slug: 'bob', ts: now, alive: true } })).status, 'offline');
  assert.equal(resolveOfficeConnection(sources({ settings, now, presence: { pid: 4242, slug: 'alice', ts: now, alive: true } })).status, 'offline');
});

// ── gathering from disk + SecretStorage ────────────────────────────────────

test('collectOfficeSources: settings written by the CLI connect code', async () => {
  const root = tmpDir('autodev-conn-settings-');
  const key = token();
  applyWsUrl(root, wsUrl('app.pixeloffice.org', key, 'bob'), { reenableOfficeMcp: true });
  const conn = resolveOfficeConnection(await collectOfficeSources(context(), root, { loopState: 'idle', home: tmpDir('autodev-conn-home-') }));
  assert.equal(conn.connected, true);
  assert.equal(conn.source, 'settings');
  assert.equal(conn.agentSlug, 'bob');
  assertNoToken(conn, key);
});

test('collectOfficeSources: OAuth record from SecretStorage + workspaceState slug', async () => {
  const root = tmpDir('autodev-conn-oauth-');
  const key = token();
  const ctx = context();
  const officeToken: OfficeToken = {
    access_token: key,
    token_type: 'Bearer',
    office: { slug: 'acme', name: 'Acme HQ' },
    agent: { slug: 'bob', name: 'Bob' },
    api_url: 'https://app.pixeloffice.org',
    ws_url: wsUrl('app.pixeloffice.org', key, 'bob'),
  };
  await ctx.secrets.store(officeSecretKey(root), serializeOfficeSecret(officeToken, 'https://app.pixeloffice.org', officeToken.ws_url));
  await ctx.workspaceState.update(OFFICE_SLUG_STATE_KEY, 'acme');
  const conn = resolveOfficeConnection(await collectOfficeSources(ctx, root, { loopState: 'idle', home: tmpDir('autodev-conn-home-') }));
  assert.equal(conn.source, 'sign-in');
  assert.equal(conn.officeName, 'Acme HQ');
  assert.equal(conn.agentName, 'Bob');
  assertNoToken(conn, key);
});

test('collectOfficeSources: attached folder, character-folders map, presence lock', async () => {
  const root = tmpDir('autodev-conn-attached-');
  const home = tmpDir('autodev-conn-home-');
  const key = token();
  fs.mkdirSync(path.join(root, '.autodev'), { recursive: true });
  fs.writeFileSync(path.join(root, '.autodev', 'settings.json'), JSON.stringify({
    attachedFolder: true,
    wsUrl: wsUrl('app.pixeloffice.org', key, 'carol'),
  }));
  const map = path.join(home, '.autodev', 'character-folders.json');
  fs.mkdirSync(path.dirname(map), { recursive: true });
  fs.writeFileSync(map, JSON.stringify({ version: 1, offices: { Acme: { 42: { path: root, slug: 'carol', name: 'Carol' } } } }));
  // A live process that is not this one: the test runner's parent.
  fs.writeFileSync(path.join(root, '.autodev', 'ws-presence.lock'), JSON.stringify({ pid: process.ppid, slug: 'carol', ts: Date.now() }));

  const src = await collectOfficeSources(context(), root, { loopState: 'idle', home, characterFoldersFile: map });
  assert.equal(src.attached, true);
  assert.deepEqual(src.character, { officeSlug: 'acme', agentId: '42', agentSlug: 'carol', name: 'Carol', mode: 'loop' });
  assert.equal(src.presence?.alive, true);
  const conn = resolveOfficeConnection(src);
  assert.equal(conn.setup, 'attached');
  assert.equal(conn.agentName, 'Carol');
  assert.equal(conn.status, 'online');
});

test('findCharacterFolder and detectOfficeFolder', () => {
  const home = tmpDir('autodev-conn-home-');
  const map = path.join(home, 'character-folders.json');
  const project = tmpDir('autodev-conn-proj-');
  fs.writeFileSync(map, JSON.stringify({ version: 1, offices: { team: { a1: { path: project, mode: 'session' } } } }));
  assert.deepEqual(findCharacterFolder(project, map), { officeSlug: 'team', agentId: 'a1', mode: 'session' });
  assert.equal(findCharacterFolder(tmpDir('autodev-conn-other-'), map), undefined);

  const appRoot = path.join(home, '.autodev-app', 'offices', 'acme', 'bob');
  fs.mkdirSync(appRoot, { recursive: true });
  assert.deepEqual(detectOfficeFolder(appRoot, home), { officeSlug: 'acme' });
  const marked = tmpDir('autodev-conn-root-');
  fs.mkdirSync(path.join(marked, 'zeta', 'kim'), { recursive: true });
  fs.writeFileSync(path.join(marked, 'zeta', '.autodev-office'), '');
  assert.deepEqual(detectOfficeFolder(path.join(marked, 'zeta', 'kim'), home), { officeSlug: 'zeta' });
  assert.equal(detectOfficeFolder(project, home), undefined);
});

// ── SyntheticMem ───────────────────────────────────────────────────────────

test('memory: nothing, sign-in, pasted key, demo key, off', () => {
  const now = 10_000_000;
  assert.equal(resolveMemoryConnection({ now }).connected, false);

  const signedIn = token();
  const viaOAuth = resolveMemoryConnection({
    now,
    oauth: { accessToken: signedIn, issuer: 'https://syntheticmem.com', mcpUrl: 'https://syntheticmem.com/api/mcp', agentId: '7', agentName: 'Ada' },
    entry: { url: 'https://syntheticmem.com/api/mcp', bearer: signedIn, enabled: true },
  });
  assert.equal(viaOAuth.connected, true);
  assert.equal(viaOAuth.source, 'sign-in');
  assert.equal(viaOAuth.agentName, 'Ada');
  assert.equal(viaOAuth.host, 'syntheticmem.com');
  assertNoToken(viaOAuth, signedIn);

  const pasted = token();
  const viaKey = resolveMemoryConnection({ now, entry: { url: 'https://syntheticmem.com/api/mcp', bearer: pasted, enabled: true } });
  assert.equal(viaKey.source, 'key');
  assert.equal(viaKey.tokenHint, maskToken(pasted));
  assertNoToken(viaKey, pasted);

  const demoKey = token();
  const marker = demoMarkerFor(demoKey, 24, now);
  const demo = resolveMemoryConnection({ now: now + 3_600_000, demo: marker, entry: { bearer: demoKey, enabled: true } });
  assert.equal(demo.source, 'demo');
  assert.equal(demo.expired, false);
  const expired = resolveMemoryConnection({ now: now + 25 * 3_600_000, demo: marker, entry: { bearer: demoKey, enabled: true } });
  assert.equal(expired.expired, true);
  assert.equal(expired.statusLabel, 'Demo expired');
  // A pasted key never matches the demo marker.
  assert.equal(resolveMemoryConnection({ now, demo: marker, entry: { bearer: pasted, enabled: true } }).source, 'key');

  const off = resolveMemoryConnection({ now, entry: { bearer: pasted, enabled: false } });
  assert.equal(off.connected, false);
  assert.equal(off.off, true);
  const offOAuth = resolveMemoryConnection({
    now,
    oauth: { accessToken: signedIn, issuer: 'https://syntheticmem.com', mcpUrl: 'https://syntheticmem.com/api/mcp', agentId: '7', agentName: 'Ada' },
    entry: { bearer: signedIn, enabled: false },
  });
  assert.equal(offOAuth.off, true);
});

test('memory: an OAuth record wins over a different MCP bearer (injected before every sync)', () => {
  const signedIn = token();
  const other = token();
  const conn = resolveMemoryConnection({
    now: 0,
    oauth: { accessToken: signedIn, issuer: 'https://syntheticmem.com', mcpUrl: 'https://syntheticmem.com/api/mcp', agentId: '7', agentName: 'Ada' },
    entry: { bearer: other, enabled: false },
  });
  assert.equal(conn.connected, true);
  assert.equal(conn.tokenHint, maskToken(signedIn));
});

test('collectMemorySources: MCP entry, OAuth record and demo marker', async () => {
  const root = tmpDir('autodev-conn-mem-');
  const ctx = context();
  const entry = remoteCatalogEntry('syntheticmem');
  assert.ok(entry);
  const pasted = token();
  saveProjectUserMcp(root, { syntheticmem: remoteServerSpec(entry, pasted) });
  let conn = resolveMemoryConnection(await collectMemorySources(ctx, root));
  assert.equal(conn.connected, true);
  assert.equal(conn.source, 'key');

  await ctx.workspaceState.update(MEMORY_DEMO_STATE_KEY, demoMarkerFor(pasted, 24, Date.now()));
  conn = resolveMemoryConnection(await collectMemorySources(ctx, root));
  assert.equal(conn.source, 'demo');

  const signedIn = token();
  await ctx.secrets.store(memorySecretKey(root), serializeMemorySecret({
    access_token: signedIn,
    token_type: 'Bearer',
    agent: { id: '7', name: 'Ada' },
    mcp_url: 'https://syntheticmem.com/api/mcp',
  }, 'https://syntheticmem.com'));
  conn = resolveMemoryConnection(await collectMemorySources(ctx, root));
  assert.equal(conn.source, 'sign-in');
  assert.equal(conn.agentName, 'Ada');
  assertNoToken(conn, signedIn);
  assertNoToken(conn, pasted);
});
