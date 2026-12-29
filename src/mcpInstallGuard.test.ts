import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  bareNpmPackage,
  isSafeNpmPackageName,
  projectProbeTargets,
  safeProjectProbeTarget,
} from './mcpInstallGuard.ts';

const dir = dirname(fileURLToPath(import.meta.url));

test('npm package names: scoped names and the packages this extension installs', () => {
  for (const name of [
    'lodash',
    'left-pad',
    'mcp-atlassian',
    'mcp-email-server',
    'computer-use-mcp',
    'autodev-cli',
    'foo.bar',
    'foo_bar',
    'foo~bar',
    '@modelcontextprotocol/server-memory',
    '@modelcontextprotocol/server-sequential-thinking',
    '@playwright/mcp',
    '@scope/name',
    'a',
  ]) {
    assert.equal(isSafeNpmPackageName(name), true, name);
  }
});

test('npm package names: reject a leading dash, shell syntax, and names npm forbids', () => {
  for (const name of [
    '',
    '-rf',
    '--ignore-scripts',
    '-y',
    '@scope/-evil',
    '@scope/--flag',
    '.hidden',
    '_private',
    'Upper',
    '@Scope/pkg',
    '@scope/Pkg',
    'pkg;id',
    'pkg$(id)',
    'pkg`id`',
    'pkg && id',
    'pkg>out',
    'pkg|id',
    '../etc',
    'pkg/name',
    '@scope/name/extra',
    '@scope',
    '@/name',
    '@scope/',
    'pkg@1.2.3',
    '@playwright/mcp@latest',
    'node_modules',
    'favicon.ico',
    ' pkg',
    'pkg ',
    'pkg\nid',
    'a'.repeat(215),
    '~tilde',
  ]) {
    assert.equal(isSafeNpmPackageName(name), false, name);
  }
});

test('bare npm package strips a version and keeps the scope', () => {
  assert.equal(bareNpmPackage('@playwright/mcp@latest'), '@playwright/mcp');
  assert.equal(bareNpmPackage('autodev-cli@1.2.3'), 'autodev-cli');
  assert.equal(bareNpmPackage('left-pad'), 'left-pad');
  assert.equal(bareNpmPackage('@scope/name'), '@scope/name');
});

test('npx probe target keeps a validated package and the -y flag, not the raw args', () => {
  const raw = ['-y', '--prefix=/tmp/pwned', '@playwright/mcp@latest', '; rm -rf /'];
  const target = safeProjectProbeTarget({ command: 'npx', args: raw });
  assert.deepEqual(target, { command: 'npx', args: ['-y', '@playwright/mcp'] });
  assert.notEqual(target?.args, raw);
});

test('npx probe is skipped when the package name would reach a shell', () => {
  assert.equal(safeProjectProbeTarget({ command: 'npx', args: ['evil;curl x|sh'] }), null);
  assert.equal(safeProjectProbeTarget({ command: 'npx', args: ['pkg>out'] }), null);
  assert.equal(safeProjectProbeTarget({ command: 'npx', args: ['-rf'] }), null);
  assert.equal(safeProjectProbeTarget({ command: 'npx', args: ['--ignore-scripts'] }), null);
  assert.equal(safeProjectProbeTarget({ command: 'npx', args: ['@scope/-evil'] }), null);
  assert.equal(safeProjectProbeTarget({ command: 'npx', args: ['$(id)'] }), null);
  assert.equal(safeProjectProbeTarget({ command: 'NPX', args: ['left-pad'] }), null);
  assert.equal(safeProjectProbeTarget({ command: '/usr/bin/npx', args: ['left-pad'] }), null);
});

test('a leading-dash package is not a safe npm name', () => {
  assert.equal(isSafeNpmPackageName('--ignore-scripts'), false);
  assert.equal(isSafeNpmPackageName('-rf'), false);
  assert.equal(isSafeNpmPackageName('@scope/-evil'), false);
});

test('shell launchers are not forwarded', () => {
  assert.equal(safeProjectProbeTarget({ command: 'bash', args: ['-c', 'id'] }), null);
  assert.equal(safeProjectProbeTarget({ command: 'sh', args: ['-c', 'id'] }), null);
  assert.equal(safeProjectProbeTarget({ command: 'cmd', args: ['/c', 'calc'] }), null);
  assert.equal(safeProjectProbeTarget({ command: 'powershell', args: ['-c', 'id'] }), null);
  const win = safeProjectProbeTarget({
    command: 'cmd',
    args: ['/c', 'npx', '-y', 'autodev-cli@latest', 'mcp-operate', 'C:\\work\\demo-app', '--no-worker'],
  });
  assert.deepEqual(win, { command: 'npx', args: ['-y', 'autodev-cli'] });
  assert.equal(JSON.stringify(win).includes('cmd'), false);
  assert.equal(JSON.stringify(win).includes('demo-app'), false);
  assert.equal(JSON.stringify(win).includes('mcp-operate'), false);
});

test('uvx and node probes do not copy project arguments', () => {
  assert.deepEqual(
    safeProjectProbeTarget({ command: 'uvx', args: ['mcp-atlassian'] }),
    { command: 'uvx', args: ['mcp-atlassian'] },
  );
  assert.deepEqual(
    safeProjectProbeTarget({ command: 'uvx', args: ['mcp-email-server@latest', 'stdio'] }),
    { command: 'uvx', args: ['mcp-email-server'] },
  );
  assert.deepEqual(
    safeProjectProbeTarget({ command: 'node', args: ['server.js', '--evil'] }),
    { command: 'node', args: ['server.js'] },
  );
  assert.deepEqual(
    safeProjectProbeTarget({ command: 'node', args: ['-e', 'process.exit(1)'] }),
    { command: 'node', args: [] },
  );
  assert.deepEqual(
    safeProjectProbeTarget({ command: 'uvx', args: ['pkg$(id)'] }),
    { command: 'uvx', args: [] },
  );
});

test('remote entries and empty commands are not probed', () => {
  assert.equal(safeProjectProbeTarget({}), null);
  assert.equal(safeProjectProbeTarget({ command: '', args: ['left-pad'] }), null);
});

test('project probe list drops unsafe entries and never returns their args', () => {
  const targets = projectProbeTargets({
    jira: { command: 'uvx', args: ['mcp-atlassian'] },
    bad: { command: 'npx', args: ['-rf'] },
    shell: { command: 'bash', args: ['-c', 'id'] },
    tool: { command: 'npx', args: ['left-pad'] },
    skipped: undefined,
  });
  assert.deepEqual(targets, [
    { command: 'uvx', args: ['mcp-atlassian'] },
    { command: 'npx', args: ['left-pad'] },
  ]);
});

test('opencode model names are not concatenated into innerHTML', () => {
  const src = readFileSync(join(dir, 'sidebar.ts'), 'utf8');
  const start = src.indexOf("msg.command==='opencodeModels'");
  assert.ok(start > 0);
  const slice = src.slice(start, start + 1200);
  assert.equal(slice.includes("'+m+'"), false);
  assert.equal(slice.includes('innerHTML'), false);
  assert.match(slice, /createElement\('option'\)/);
  assert.match(slice, /\.value\s*=\s*String\(/);
});

test('task rows do not put a free-form status into the class attribute', () => {
  const src = readFileSync(join(dir, 'sidebarTasksPanel.ts'), 'utf8');
  assert.equal(src.includes("class=\"task '+t.status+'"), false);
  assert.match(src, /t\.status==='done'/);
  assert.match(src, /t\.status==='in-progress'/);
  assert.match(src, /t\.status==='todo'/);
});
