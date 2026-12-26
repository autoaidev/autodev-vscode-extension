// Save All on a folder the AutoDev app manages.
// mcpOnly is the reported setup; the write gate is attachedFolder.
import './oauthTestHome.ts';
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { copilotMcpConfigPath } from 'autodev-cli/configManager';
import { saveProjectUserMcp } from 'autodev-cli/core/projectMcp';
import { makeTmp } from './testTmp.ts';
import { mcpSavedNotice, removeUserMcp, saveUserMcp, syncWorkspaceMcp } from './mcpProjectSync.ts';

const OFFICE = 'pixel-office-ada';
const OFFICE_ENTRY = {
  command: 'cmd',
  args: ['/c', 'npx', '-y', 'autodev-cli@latest', 'mcp-operate', 'c:\\work\\demo-app', '--no-worker'],
};
const BUILTINS = ['memory', 'playwright', 'sequential-thinking', 'computer-use-mcp'];

function writeSettings(root: string, extra: Record<string, unknown> = {}): void {
  const dir = path.join(root, '.autodev');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ attachedFolder: true, mcpOnly: true, ...extra }, null, 2));
}

function readJson(file: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
}

function serversOf(file: string, key: string): Record<string, Record<string, unknown>> {
  const bag = readJson(file)[key];
  assert.equal(typeof bag, 'object');
  assert.ok(bag && !Array.isArray(bag));
  return bag as Record<string, Record<string, unknown>>;
}

test('mcpSavedNotice names the file the Tools tab just wrote', () => {
  assert.equal(mcpSavedNotice(1), '1 MCP server saved to .mcp.json.');
  assert.equal(mcpSavedNotice(4), '4 MCP servers saved to .mcp.json.');
});

test('attached Save All writes enabled servers beside the office entry', () => {
  const root = makeTmp('mcp-sync-attached-');
  writeSettings(root);
  const mcpFile = path.join(root, '.mcp.json');
  fs.writeFileSync(mcpFile, JSON.stringify({
    note: 'keep',
    mcpServers: { [OFFICE]: OFFICE_ENTRY },
  }, null, 2));
  fs.mkdirSync(path.join(root, '.vscode'), { recursive: true });
  fs.writeFileSync(path.join(root, '.vscode', 'mcp.json'), JSON.stringify({
    servers: {
      'notes-local': { command: 'notes', args: [] },
      'mcp-atlassian': { command: 'old', args: [] },
    },
  }, null, 2));
  fs.writeFileSync(path.join(root, 'opencode.json'), JSON.stringify({
    provider: 'keep-me',
    mcp: { 'notes-local': { type: 'local', command: ['notes'], enabled: true } },
  }, null, 2));
  fs.mkdirSync(path.join(root, '.grok'), { recursive: true });
  fs.writeFileSync(path.join(root, '.grok', 'config.toml'), 'model = "grok-test"\n\n[mcp_servers.foreign-grok]\ncommand = "stay"\nargs = []\nenabled = true\n\n[other]\nkeep = true\n');

  assert.throws(
    () => saveProjectUserMcp(root, { 'my-tool': { command: 'node', args: ['server.js'] } }),
    (err: unknown) => err instanceof Error && err.name === 'AttachedFolderWriteError',
  );
  // The form's custom card for the office row must not replace the app's entry.
  saveUserMcp(root, {
    [OFFICE]: { command: 'nope', args: [], enabled: false },
    'my-tool': { command: 'node', args: ['server.js'] },
    'mcp-atlassian': {
      command: 'npx',
      args: ['-y', 'mcp-atlassian'],
      env: { JIRA_API_TOKEN: 'jira-test-token' },
      enabled: false,
    },
  });

  const names = syncWorkspaceMcp(root);
  const mcp = serversOf(mcpFile, 'mcpServers');
  assert.deepEqual(mcp[OFFICE], OFFICE_ENTRY);
  assert.equal(readJson(mcpFile).note, 'keep');
  assert.equal(mcp['pixel-office'], undefined);
  for (const name of BUILTINS) {
    assert.equal(mcp[name].command, 'npx');
    assert.equal((mcp[name]._meta as { kind?: string }).kind, 'builtin');
  }
  assert.equal(mcp['my-tool'].command, 'node');
  assert.deepEqual(mcp['my-tool'].args, ['server.js']);
  assert.equal(mcp['mcp-atlassian'], undefined);
  assert.ok(names.includes('memory'));
  assert.ok(names.includes(OFFICE));
  assert.equal(names.length, 6);

  const disabled = serversOf(path.join(root, '.autodev', 'mcp-disabled.json'), 'mcpServers');
  assert.equal((disabled['mcp-atlassian'].env as { JIRA_API_TOKEN?: string }).JIRA_API_TOKEN, 'jira-test-token');
  assert.equal(disabled['mcp-atlassian'].enabled, false);

  const vscode = serversOf(path.join(root, '.vscode', 'mcp.json'), 'servers');
  const opencode = readJson(path.join(root, 'opencode.json'));
  const ocMcp = opencode.mcp as Record<string, { command?: string[]; timeout?: number }>;
  const grok = fs.readFileSync(path.join(root, '.grok', 'config.toml'), 'utf8');
  const copilot = serversOf(copilotMcpConfigPath(root), 'mcpServers');
  for (const name of [...BUILTINS, OFFICE, 'my-tool']) {
    assert.ok(vscode[name], name);
    assert.ok(ocMcp[name], name);
    assert.ok(grok.includes(`[mcp_servers.${name}]`), name);
  }
  // The loop's Copilot file stays the CLI's: built-ins and user servers, no app office row.
  for (const name of [...BUILTINS, 'my-tool']) { assert.ok(copilot[name], name); }
  assert.equal(copilot[OFFICE], undefined);
  assert.equal(vscode['notes-local'].command, 'notes');
  assert.equal(vscode['mcp-atlassian'], undefined);
  assert.equal(vscode[OFFICE].command, 'cmd');
  assert.deepEqual(vscode[OFFICE].args, OFFICE_ENTRY.args);
  assert.equal(ocMcp.memory.command?.[0], 'npx');
  assert.equal(ocMcp.memory.timeout, 90000);
  assert.equal((opencode.experimental as { mcp_timeout?: number }).mcp_timeout, 90000);
  assert.equal(opencode.provider, 'keep-me');
  assert.ok(grok.includes('model = "grok-test"'));
  assert.ok(grok.includes('keep = true'));
  assert.ok(grok.includes('--no-worker'));
  assert.ok(grok.includes('[mcp_servers.foreign-grok]'));
  assert.ok(grok.includes('command = "stay"'));
  assert.equal(grok.split('[mcp_servers.memory]').length, 2);
  assert.equal(fs.existsSync(path.join(root, '.claude', 'settings.json')), false);
  assert.equal(fs.existsSync(path.join(root, '.gitignore')), false);
  assert.equal(fs.existsSync(path.join(process.env.HOME || '', '.claude.json')), false);

  const again = syncWorkspaceMcp(root);
  assert.deepEqual(serversOf(mcpFile, 'mcpServers')[OFFICE], OFFICE_ENTRY);
  assert.deepEqual(again.sort(), names.sort());

  writeSettings(root, { disabledBuiltinMcp: ['playwright'] });
  syncWorkspaceMcp(root);
  const afterToggle = serversOf(mcpFile, 'mcpServers');
  assert.equal(afterToggle.playwright, undefined);
  assert.equal(afterToggle.memory.command, 'npx');
  assert.deepEqual(afterToggle[OFFICE], OFFICE_ENTRY);
  assert.equal(serversOf(path.join(root, '.vscode', 'mcp.json'), 'servers').playwright, undefined);
  assert.equal(serversOf(path.join(root, '.vscode', 'mcp.json'), 'servers').memory.command, 'npx');
  const grokAfter = fs.readFileSync(path.join(root, '.grok', 'config.toml'), 'utf8');
  assert.equal(grokAfter.includes('[mcp_servers.playwright]'), false);
  assert.ok(grokAfter.includes('[mcp_servers.foreign-grok]'));

  assert.equal(removeUserMcp(root, OFFICE), false);
  assert.equal(removeUserMcp(root, 'memory'), false);
  assert.equal(serversOf(mcpFile, 'mcpServers').memory.command, 'npx');
  assert.deepEqual(serversOf(mcpFile, 'mcpServers')[OFFICE], OFFICE_ENTRY);
  assert.equal(removeUserMcp(root, 'my-tool'), true);
  syncWorkspaceMcp(root);
  assert.equal(serversOf(mcpFile, 'mcpServers')['my-tool'], undefined);
  assert.equal(serversOf(path.join(root, '.vscode', 'mcp.json'), 'servers')['my-tool'], undefined);
  assert.equal((readJson(path.join(root, 'opencode.json')).mcp as Record<string, unknown>)['my-tool'], undefined);
  assert.equal(fs.readFileSync(path.join(root, '.grok', 'config.toml'), 'utf8').includes('[mcp_servers.my-tool]'), false);
  assert.equal(serversOf(copilotMcpConfigPath(root), 'mcpServers')['my-tool'], undefined);
  assert.equal(serversOf(path.join(root, '.vscode', 'mcp.json'), 'servers')['notes-local'].command, 'notes');
  assert.deepEqual(serversOf(mcpFile, 'mcpServers')[OFFICE], OFFICE_ENTRY);
});

test('attached sync writes a remote server and its headers to every provider file', () => {
  const root = makeTmp('mcp-sync-remote-');
  writeSettings(root);
  fs.writeFileSync(path.join(root, '.mcp.json'), JSON.stringify({ mcpServers: { [OFFICE]: OFFICE_ENTRY } }, null, 2));
  saveUserMcp(root, {
    syntheticmem: {
      type: 'http',
      url: 'https://example.test/mcp',
      headers: { Authorization: 'Bearer memory-test' },
    },
  });
  syncWorkspaceMcp(root);
  const mcp = serversOf(path.join(root, '.mcp.json'), 'mcpServers');
  assert.equal(mcp.syntheticmem.url, 'https://example.test/mcp');
  assert.equal((mcp.syntheticmem.headers as { Authorization?: string }).Authorization, 'Bearer memory-test');
  assert.deepEqual(mcp[OFFICE], OFFICE_ENTRY);
  const vscode = serversOf(path.join(root, '.vscode', 'mcp.json'), 'servers');
  assert.equal(vscode.syntheticmem.type, 'http');
  assert.equal((vscode.syntheticmem.headers as { Authorization?: string }).Authorization, 'Bearer memory-test');
  const oc = (readJson(path.join(root, 'opencode.json')).mcp as Record<string, { type?: string; url?: string; headers?: { Authorization?: string } }>).syntheticmem;
  assert.equal(oc.type, 'remote');
  assert.equal(oc.url, 'https://example.test/mcp');
  assert.equal(oc.headers?.Authorization, 'Bearer memory-test');
  const grok = fs.readFileSync(path.join(root, '.grok', 'config.toml'), 'utf8');
  assert.ok(grok.includes('[mcp_servers.syntheticmem.headers]'));
  assert.ok(grok.includes('Bearer memory-test'));
  const copilot = serversOf(copilotMcpConfigPath(root), 'mcpServers');
  assert.equal(copilot.syntheticmem.url, 'https://example.test/mcp');
  assert.equal((copilot.syntheticmem.headers as { Authorization?: string }).Authorization, 'Bearer memory-test');
});

test('a project .mcp.json that does not parse is left unchanged', () => {
  const root = makeTmp('mcp-sync-bad-');
  writeSettings(root);
  const mcpFile = path.join(root, '.mcp.json');
  fs.writeFileSync(mcpFile, '{ not json');
  const before = fs.readFileSync(mcpFile);
  assert.throws(() => saveUserMcp(root, { 'my-tool': { command: 'node', args: ['server.js'] } }));
  assert.ok(fs.readFileSync(mcpFile).equals(before));
  assert.throws(() => syncWorkspaceMcp(root));
  assert.ok(fs.readFileSync(mcpFile).equals(before));

  const commented = '{ /* keep */ "mcpServers": {} }\n';
  fs.writeFileSync(mcpFile, commented);
  assert.throws(() => saveUserMcp(root, { 'my-tool': { command: 'node', args: ['server.js'] } }));
  assert.equal(fs.readFileSync(mcpFile, 'utf8'), commented);
  assert.throws(() => syncWorkspaceMcp(root));
  assert.equal(fs.readFileSync(mcpFile, 'utf8'), commented);
});

test('a normal folder still syncs through the CLI', () => {
  const root = makeTmp('mcp-sync-plain-');
  const names = syncWorkspaceMcp(root);
  const mcp = serversOf(path.join(root, '.mcp.json'), 'mcpServers');
  assert.equal(mcp.memory.command, 'npx');
  assert.ok(names.includes('memory'));
  saveUserMcp(root, {
    'mcp-atlassian': {
      command: 'npx',
      args: ['-y', 'mcp-atlassian'],
      env: { JIRA_API_TOKEN: 'jira-test-token' },
      enabled: false,
    },
  });
  const after = serversOf(path.join(root, '.mcp.json'), 'mcpServers');
  assert.equal(after['mcp-atlassian'], undefined);
  assert.equal(after.memory.command, 'npx');
  const disabled = serversOf(path.join(root, '.autodev', 'mcp-disabled.json'), 'mcpServers');
  assert.equal((disabled['mcp-atlassian'].env as { JIRA_API_TOKEN?: string }).JIRA_API_TOKEN, 'jira-test-token');
});

function git(root: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.email=t@example.test', '-c', 'user.name=t', ...args], { cwd: root, encoding: 'utf8' });
}

test('attached sync git-excludes the files it writes and refuses a tracked one', () => {
  const root = makeTmp('mcp-sync-git-');
  git(root, 'init', '-q');
  writeSettings(root);
  const mcpFile = path.join(root, '.mcp.json');
  fs.writeFileSync(mcpFile, JSON.stringify({ mcpServers: { [OFFICE]: OFFICE_ENTRY } }, null, 2));
  saveUserMcp(root, { jira: { command: 'npx', args: ['-y', 'mcp-atlassian'], env: { JIRA_API_TOKEN: 'jira-test-token' } } });
  syncWorkspaceMcp(root);
  assert.equal(serversOf(mcpFile, 'mcpServers').jira.command, 'npx');
  // Nothing outside .autodev/ (excluded by protectCredentialCopies) is visible to git.
  const visible = git(root, 'status', '--porcelain', '-uall').split('\n').filter((l) => l && !l.includes('.autodev/'));
  assert.deepEqual(visible, []);

  const tracked = makeTmp('mcp-sync-tracked-');
  git(tracked, 'init', '-q');
  writeSettings(tracked);
  const trackedFile = path.join(tracked, '.mcp.json');
  fs.writeFileSync(trackedFile, JSON.stringify({ mcpServers: { [OFFICE]: OFFICE_ENTRY } }, null, 2));
  git(tracked, 'add', '-f', '.mcp.json');
  git(tracked, 'commit', '-qm', 'init');
  const before = fs.readFileSync(trackedFile, 'utf8');
  assert.throws(() => saveUserMcp(tracked, { jira: { command: 'npx', args: [], env: { JIRA_API_TOKEN: 'jira-test-token' } } }), /tracked by git/);
  assert.throws(() => syncWorkspaceMcp(tracked), /tracked by git/);
  assert.equal(fs.readFileSync(trackedFile, 'utf8'), before);
});

test('attached Save keeps keys of a hand-written server the form does not show', () => {
  const root = makeTmp('mcp-sync-hand-');
  writeSettings(root);
  const mcpFile = path.join(root, '.mcp.json');
  fs.writeFileSync(mcpFile, JSON.stringify({
    mcpServers: { [OFFICE]: OFFICE_ENTRY, mine: { type: 'stdio', command: 'node', args: ['s.js'], cwd: 'tools', timeout: 9 } },
  }, null, 2));
  saveUserMcp(root, { mine: { command: 'node', args: ['s2.js'] } });
  const mine = serversOf(mcpFile, 'mcpServers').mine;
  assert.deepEqual(mine.args, ['s2.js']);
  assert.equal(mine.cwd, 'tools');
  assert.equal(mine.timeout, 9);
  assert.equal(mine.type, 'stdio');
});

test('attached sync wraps built-in npx in cmd /c on Windows', () => {
  const root = makeTmp('mcp-sync-win-');
  writeSettings(root);
  fs.writeFileSync(path.join(root, '.mcp.json'), JSON.stringify({ mcpServers: { [OFFICE]: OFFICE_ENTRY } }, null, 2));
  syncWorkspaceMcp(root, 'win32');
  const mcp = serversOf(path.join(root, '.mcp.json'), 'mcpServers');
  assert.equal(mcp.memory.command, 'cmd');
  assert.deepEqual((mcp.memory.args as string[]).slice(0, 3), ['/c', 'npx', '-y']);
  assert.deepEqual(mcp[OFFICE], OFFICE_ENTRY);
});

test('attached sync leaves office-pushed servers in the loop Copilot file', () => {
  const root = makeTmp('mcp-sync-pushed-');
  writeSettings(root);
  fs.writeFileSync(path.join(root, '.mcp.json'), JSON.stringify({ mcpServers: { [OFFICE]: OFFICE_ENTRY } }, null, 2));
  fs.writeFileSync(path.join(root, '.autodev', 'mcp-remote.json'), JSON.stringify({ mcpServers: { pushed: { type: 'http', url: 'https://example.test/mcp' } } }));
  syncWorkspaceMcp(root);
  assert.equal(serversOf(copilotMcpConfigPath(root), 'mcpServers').pushed.url, 'https://example.test/mcp');
});
