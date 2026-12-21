import './oauthTestHome.ts';
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { execFileSync } from 'child_process';
import { randomBytes } from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { applyWsUrl } from 'autodev-cli/connect';
import { remoteCatalogEntry, remoteServerSpec } from 'autodev-cli/core/mcpCatalog';
import { loadProjectUserMcp, saveProjectUserMcp } from 'autodev-cli/core/projectMcp';
import { loadSettingsForRoot } from 'autodev-cli/core/settingsLoader';
import {
  memorySecretKey,
  officeSecretKey,
  OFFICE_SLUG_STATE_KEY,
  type MemoryToken,
  type OfficeToken,
} from './oauthClient.ts';
import {
  applyMemoryConnection,
  applyOfficeConnection,
  clearCurrentOfficeSecret,
  disconnectSyntheticMem,
  injectStoredTokens,
  type OAuthWorkspaceContext,
} from './oauthWorkspace.ts';

function freshToken(): string {
  return `agt_${randomBytes(18).toString('hex')}`;
}

function officeToken(access: string, slug: string): OfficeToken {
  return {
    access_token: access,
    token_type: 'Bearer',
    office: { slug, name: slug },
    agent: { slug: `${slug}-agent`, name: slug },
    api_url: 'https://app.pixeloffice.org',
    ws_url: `wss://app.pixeloffice.org/ws?token=${access}&endpoint=${slug}-agent`,
  };
}

function memoryToken(access: string, origin: string): MemoryToken {
  return {
    access_token: access,
    token_type: 'Bearer',
    agent: { id: '7', name: 'Ada' },
    mcp_url: `${origin}/api/mcp`,
  };
}

/** One SecretStorage shared by every window, and a separate workspaceState per window. */
function sharedVault(): { context: () => OAuthWorkspaceContext; hasSecret: (key: string) => boolean } {
  const secrets = new Map<string, string>();
  return {
    hasSecret: (key) => secrets.has(key),
    context: () => {
      const ws = new Map<string, unknown>();
      return {
        secrets: {
          get: (key) => Promise.resolve(secrets.get(key)),
          store: (key, value) => {
            secrets.set(key, value);
            return Promise.resolve();
          },
          delete: (key) => {
            secrets.delete(key);
            return Promise.resolve();
          },
        },
        workspaceState: {
          get: <T>(key: string) => ws.get(key) as T | undefined,
          update: (key, value) => {
            if (value === undefined) { ws.delete(key); } else { ws.set(key, value); }
            return Promise.resolve();
          },
        },
      };
    },
  };
}

function makeRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'autodev-oauth-ws-'));
  execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'ignore' });
  return root;
}

function gitIgnored(root: string, rel: string): boolean {
  try {
    execFileSync('git', ['check-ignore', '-q', '--no-index', '--', rel], {
      cwd: root,
      stdio: 'ignore',
    });
    return true;
  } catch {
    return false;
  }
}

/** Project-relative paths whose contents include `bearer`. The bearer is never returned. */
function filesWithBearer(root: string, bearer: string): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === '.git') { continue; }
      const abs = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(abs);
        continue;
      }
      if (!ent.isFile()) { continue; }
      let text = '';
      try { text = fs.readFileSync(abs, 'utf8'); } catch { continue; }
      if (text.includes(bearer)) {
        found.push(path.relative(root, abs).split(path.sep).join('/'));
      }
    }
  };
  if (fs.existsSync(root)) { walk(root); }
  return found.sort();
}

function assertBearerFilesIgnored(root: string, bearer: string): string[] {
  const found = filesWithBearer(root, bearer);
  assert.ok(found.length > 0, 'expected a bearer file copy in the project');
  for (const rel of found) {
    assert.equal(gitIgnored(root, rel), true, `${rel} holds a bearer and is not git-ignored`);
    const mode = fs.statSync(path.join(root, ...rel.split('/'))).mode & 0o777;
    assert.equal(mode, 0o600, `${rel} holds a bearer and is not mode 0600`);
  }
  return found;
}

test('cross-workspace OAuth isolation', { timeout: 120_000 }, async (t) => {
  const vault = sharedVault();
  const roots: string[] = [];
  const root = (): string => {
    const dir = makeRoot();
    roots.push(dir);
    return dir;
  };
  t.after(() => {
    for (const dir of roots) { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  await t.test('office inject writes only the root that ran Connect', async () => {
    const tokenA = freshToken();
    const tokenB = freshToken();
    assert.equal(tokenA.includes(tokenB) || tokenB.includes(tokenA), false);
    const rootA = root();
    const rootB = root();
    const ctxA = vault.context();
    const ctxB = vault.context();

    await applyOfficeConnection(ctxA, rootA, officeToken(tokenA, 'office-a'), 'https://app.pixeloffice.org');
    applyWsUrl(rootB, officeToken(tokenB, 'office-b').ws_url, { reenableOfficeMcp: true });
    const pastedKey = loadSettingsForRoot(rootB).serverApiKey;

    await injectStoredTokens(ctxB, rootB);
    assert.equal(loadSettingsForRoot(rootB).serverApiKey === pastedKey, true);
    assert.equal(filesWithBearer(rootB, tokenA).length, 0, 'project B was rewritten with project A office key');

    // The old bug stored the slug in globalState. A copied slug must still not
    // pull another root's secret into this project.
    await ctxB.workspaceState.update(OFFICE_SLUG_STATE_KEY, 'office-a');
    await injectStoredTokens(ctxB, rootB);
    assert.equal(loadSettingsForRoot(rootB).serverApiKey === tokenB, true);
    assert.equal(filesWithBearer(rootB, tokenA).length, 0, 'a copied office slug injected another workspace key');

    await clearCurrentOfficeSecret(ctxB, rootB);
    assert.equal(vault.hasSecret(officeSecretKey(rootA)), true, 'clearing B deleted A office secret');
    await injectStoredTokens(ctxA, rootA);
    assert.equal(loadSettingsForRoot(rootA).serverApiKey === tokenA, true);
    assert.equal(filesWithBearer(rootB, tokenA).length, 0, 'injecting A wrote into B');
    const officeFiles = assertBearerFilesIgnored(rootA, tokenA);
    assert.equal(officeFiles.includes('.autodev/settings.json'), true);
  });

  await t.test('memory inject does not write into a project that never connected', async () => {
    const tokenA = freshToken();
    const rootA = root();
    const rootC = root();
    const ctxA = vault.context();
    const ctxC = vault.context();
    const origin = 'https://syntheticmem.com';
    await applyMemoryConnection(ctxA, rootA, memoryToken(tokenA, origin), origin);

    const changed = await injectStoredTokens(ctxC, rootC).then(() => filesWithBearer(rootC, tokenA));
    assert.deepEqual(changed, [], 'project C received another workspace memory bearer');
    assert.equal(fs.existsSync(path.join(rootC, '.grok', 'config.toml')), false);
    assert.equal(fs.existsSync(path.join(rootC, '.mcp.json')), false);

    const written = assertBearerFilesIgnored(rootA, tokenA);
    // Every project file `mcp add` + sync actually put this bearer in.
    // Source: autodev-cli src/commands/mcp.ts and src/configManager.ts.
    for (const rel of ['.mcp.json', '.vscode/mcp.json', 'opencode.json', '.autodev/copilot-mcp.json', '.grok/config.toml']) {
      assert.equal(written.includes(rel), true, `mcp sync did not write the bearer to ${rel}`);
    }
    const homeHits = filesWithBearer(process.env.HOME || os.homedir(), tokenA);
    assert.deepEqual(homeHits, [], `bearer was written outside the project: ${homeHits.join(', ')}`);
  });

  await t.test('remove revokes only this workspace OAuth token when it equals the MCP bearer', async () => {
    const hits: string[] = [];
    const server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) { chunks.push(chunk as Buffer); }
      hits.push(Buffer.concat(chunks).toString('utf8'));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
    const origin = await new Promise<string>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (!addr || typeof addr === 'string') { reject(new Error('no port')); return; }
        resolve(`http://127.0.0.1:${addr.port}`);
      });
    });
    try {
      const tokenA = freshToken();
      const tokenPasted = freshToken();
      const rootA = root();
      const rootB = root();
      const rootD = root();
      const ctxA = vault.context();
      const ctxB = vault.context();
      const ctxD = vault.context();
      await applyMemoryConnection(ctxA, rootA, memoryToken(tokenA, origin), origin);
      await applyMemoryConnection(ctxD, rootD, memoryToken(tokenA, origin), origin);

      const entry = remoteCatalogEntry('syntheticmem');
      assert.ok(entry);
      saveProjectUserMcp(rootB, { syntheticmem: remoteServerSpec(entry, tokenA) });
      const removedB = await disconnectSyntheticMem(ctxB, rootB);
      assert.equal(removedB.revoked, false);
      assert.equal(hits.length, 0, 'remove revoked a bearer that this workspace did not mint');
      assert.equal(loadProjectUserMcp(rootB).syntheticmem, undefined);
      assert.equal(vault.hasSecret(memorySecretKey(rootA)), true, 'removing B deleted A memory secret');
      assert.ok(loadProjectUserMcp(rootA).syntheticmem);

      const mcpPath = path.join(rootD, '.mcp.json');
      const mcp = JSON.parse(fs.readFileSync(mcpPath, 'utf8')) as {
        mcpServers: { syntheticmem: { headers: { Authorization: string } } };
      };
      mcp.mcpServers.syntheticmem.headers.Authorization = `Bearer ${tokenPasted}`;
      fs.writeFileSync(mcpPath, JSON.stringify(mcp), { mode: 0o600 });
      const removedD = await disconnectSyntheticMem(ctxD, rootD);
      assert.equal(removedD.revoked, false);
      assert.equal(hits.length, 0, 'remove revoked when the MCP bearer was not the OAuth token');
      assert.equal(loadProjectUserMcp(rootD).syntheticmem, undefined);
      assert.equal(vault.hasSecret(memorySecretKey(rootD)), false);

      const removedA = await disconnectSyntheticMem(ctxA, rootA);
      assert.equal(removedA.revoked, true);
      assert.equal(hits.length, 1);
      const params = new URLSearchParams(hits[0]);
      assert.equal(params.get('token') === tokenA, true, 'revoke posted a different token');
      assert.equal(params.get('client_id'), 'autodev-vscode');
      assert.equal(loadProjectUserMcp(rootA).syntheticmem, undefined);
      assert.equal(vault.hasSecret(memorySecretKey(rootA)), false);
      assert.equal(hits[0].includes(tokenPasted), false);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
