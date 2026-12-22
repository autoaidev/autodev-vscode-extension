import './oauthTestHome.ts';
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { execFileSync } from 'child_process';
import { randomBytes } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { applyWsUrl } from 'autodev-cli/connect';
import { loadSettingsForRoot } from 'autodev-cli/core/settingsLoader';
import { officeSecretKey, OFFICE_SLUG_STATE_KEY, type OfficeToken } from './oauthClient.ts';
import {
  applyOfficeConnection,
  disconnectOffice,
  injectStoredTokens,
  unbindOfficeSettings,
  type OAuthWorkspaceContext,
} from './oauthWorkspace.ts';
import { collectOfficeSources, resolveOfficeConnection } from './connectionState.ts';

function token(): string {
  return `agt_${randomBytes(18).toString('hex')}`;
}

function ctx(): OAuthWorkspaceContext & { secretsMap: Map<string, string>; state: Map<string, unknown> } {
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

const roots: string[] = [];
function makeRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'autodev-disconnect-'));
  execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'ignore' });
  roots.push(root);
  return root;
}
test.after(() => { for (const r of roots) { fs.rmSync(r, { recursive: true, force: true }); } });

function rawSettings(root: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(path.join(root, '.autodev', 'settings.json'), 'utf8')) as Record<string, unknown>;
}

/** Project-relative files that contain `secret`. Never returns the secret itself. */
function filesWith(root: string, secret: string): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === '.git') { continue; }
      const abs = path.join(dir, ent.name);
      if (ent.isDirectory()) { walk(abs); continue; }
      if (!ent.isFile()) { continue; }
      let text = '';
      try { text = fs.readFileSync(abs, 'utf8'); } catch { continue; }
      if (text.includes(secret)) { found.push(path.relative(root, abs)); }
    }
  };
  walk(root);
  return found.sort();
}

function mcpHasOffice(root: string): boolean {
  const file = path.join(root, '.mcp.json');
  if (!fs.existsSync(file)) { return false; }
  const servers = (JSON.parse(fs.readFileSync(file, 'utf8')) as { mcpServers?: Record<string, unknown> }).mcpServers ?? {};
  return Object.keys(servers).some((name) => name === 'pixel-office' || name.startsWith('pixel-office-'));
}

test('Disconnect after an OAuth sign-in clears the secret, the slug, the binding and the office MCP entry', async () => {
  const root = makeRoot();
  const context = ctx();
  const key = token();
  const office: OfficeToken = {
    access_token: key,
    token_type: 'Bearer',
    office: { slug: 'acme', name: 'Acme HQ' },
    agent: { slug: 'bob', name: 'Bob' },
    api_url: 'https://app.pixeloffice.org',
    ws_url: `wss://app.pixeloffice.org/ws?token=${key}&endpoint=bob`,
  };
  await applyOfficeConnection(context, root, office, 'https://app.pixeloffice.org');
  // A key the user set by hand must survive.
  const settingsFile = path.join(root, '.autodev', 'settings.json');
  fs.writeFileSync(settingsFile, JSON.stringify({ ...rawSettings(root), loopInterval: 42, apiKey: 'alias-key', slug: 'alias-slug' }, null, 2));
  assert.equal(mcpHasOffice(root), true, 'Connect should have written the office MCP entry');
  assert.ok(filesWith(root, key).includes(path.join('.autodev', 'settings.json')), 'Connect should have written the key for the CLI loop');
  let conn = resolveOfficeConnection(await collectOfficeSources(context, root, { loopState: 'idle' }));
  assert.equal(conn.connected, true);
  assert.equal(conn.officeName, 'Acme HQ');

  const result = await disconnectOffice(context, root);
  assert.equal(result.settingsChanged, true);
  assert.equal(context.secretsMap.has(officeSecretKey(root)), false);
  assert.equal(context.state.has(OFFICE_SLUG_STATE_KEY), false);
  const raw = rawSettings(root);
  for (const k of ['wsUrl', 'serverBaseUrl', 'serverApiKey', 'webhookSlug', 'apiKey', 'slug', 'officeWsUrl', 'agentId']) {
    assert.equal(Object.prototype.hasOwnProperty.call(raw, k), false, `${k} is still in settings.json`);
  }
  assert.equal(raw.loopInterval, 42, 'Disconnect dropped an unrelated setting');
  assert.equal(fs.readFileSync(settingsFile, 'utf8').includes(key), false, 'the office key is still in settings.json');
  assert.equal(mcpHasOffice(root), false, 'the pixel-office MCP entry was not pruned');
  assert.deepEqual(filesWith(root, key), [], 'a project file still holds the office key after Disconnect');
  assert.equal(fs.statSync(settingsFile).mode & 0o777, 0o600);

  // The next Start must not bring it back.
  await injectStoredTokens(context, root);
  assert.equal(loadSettingsForRoot(root).serverApiKey, '');
  conn = resolveOfficeConnection(await collectOfficeSources(context, root, { loopState: 'idle' }));
  assert.equal(conn.connected, false);
});

test('Disconnect after a pasted invite (no OAuth) unbinds the same way', async () => {
  const root = makeRoot();
  const context = ctx();
  const key = token();
  applyWsUrl(root, `wss://office.example/ws?token=${key}&endpoint=kim`, { reenableOfficeMcp: true });
  assert.equal(resolveOfficeConnection(await collectOfficeSources(context, root, { loopState: 'idle' })).connected, true);
  await disconnectOffice(context, root);
  assert.equal(resolveOfficeConnection(await collectOfficeSources(context, root, { loopState: 'idle' })).connected, false);
  assert.deepEqual(filesWith(root, key), [], 'a project file still holds the pasted key after Disconnect');
  assert.equal(fs.readFileSync(path.join(root, '.autodev', 'settings.json'), 'utf8').includes(key), false);
});

test('unbindOfficeSettings refuses a settings.json that does not parse and leaves it alone', () => {
  const root = makeRoot();
  fs.mkdirSync(path.join(root, '.autodev'), { recursive: true });
  const file = path.join(root, '.autodev', 'settings.json');
  const broken = '{ "wsUrl": "wss://x/ws?token=abc&endpoint=e", ';
  fs.writeFileSync(file, broken);
  assert.throws(() => unbindOfficeSettings(root));
  assert.equal(fs.readFileSync(file, 'utf8'), broken);
});

test('unbindOfficeSettings migrates a legacy .vscode/autodev.json binding', () => {
  const root = makeRoot();
  fs.mkdirSync(path.join(root, '.vscode'), { recursive: true });
  const key = token();
  fs.writeFileSync(path.join(root, '.vscode', 'autodev.json'), JSON.stringify({ wsUrl: `wss://x.example/ws?token=${key}&endpoint=e`, loopInterval: 9 }));
  assert.equal(loadSettingsForRoot(root).serverApiKey === key, true);
  assert.equal(unbindOfficeSettings(root), true);
  assert.equal(loadSettingsForRoot(root).serverApiKey, '');
  assert.equal(loadSettingsForRoot(root).loopInterval, 9);
  assert.equal(unbindOfficeSettings(root), false, 'a second unbind changes nothing');
});

test('Disconnect checks settings.json first: a JSONC or broken file keeps the secret, the slug and the binding', async () => {
  for (const kind of ['jsonc', 'broken'] as const) {
    const root = makeRoot();
    const context = ctx();
    const key = token();
    const office: OfficeToken = {
      access_token: key,
      token_type: 'Bearer',
      office: { slug: 'acme', name: 'Acme HQ' },
      agent: { slug: 'bob', name: 'Bob' },
      api_url: 'https://app.pixeloffice.org',
      ws_url: `wss://app.pixeloffice.org/ws?token=${key}&endpoint=bob`,
    };
    await applyOfficeConnection(context, root, office, 'https://app.pixeloffice.org');
    const file = path.join(root, '.autodev', 'settings.json');
    const before = kind === 'jsonc'
      ? `{\n  // bound by hand\n  "wsUrl": "${office.ws_url}"\n}\n`
      : `{ "wsUrl": "${office.ws_url}", `;
    fs.writeFileSync(file, before);
    await assert.rejects(disconnectOffice(context, root), (err: Error) => {
      assert.match(err.message, kind === 'jsonc' ? /has comments/ : /not valid JSON/);
      assert.match(err.message, /wsUrl/, 'the error names the keys to remove by hand');
      assert.equal(err.message.includes(key), false, 'the error carries the key');
      return true;
    });
    assert.equal(fs.readFileSync(file, 'utf8') === before, true, 'settings.json was changed');
    assert.equal(context.secretsMap.has(officeSecretKey(root)), true, 'the secret was dropped before the refusal');
    assert.equal(context.state.get(OFFICE_SLUG_STATE_KEY), 'acme');
  }
});

test('Disconnect replaces settings.json in one step and leaves no temp file', async () => {
  const root = makeRoot();
  const context = ctx();
  applyWsUrl(root, `wss://office.example/ws?token=${token()}&endpoint=kim`, { reenableOfficeMcp: true });
  await disconnectOffice(context, root);
  const leftovers = fs.readdirSync(path.join(root, '.autodev')).filter((name) => name.endsWith('.tmp'));
  assert.deepEqual(leftovers, []);
  assert.equal(fs.statSync(path.join(root, '.autodev', 'settings.json')).mode & 0o777, 0o600);
});
