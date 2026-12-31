// Hook upkeep on activation: repair first, then the yes/no checks.
import './oauthTestHome.ts';
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { areClaudeHooksInstalled, areCopilotHooksInstalled, hookScriptBodies, installHooks } from 'autodev-cli/hooksManager';
import { makeTmp } from './testTmp.ts';
import { maintainWorkspaceHooks, type WorkspaceHooksDeps } from './workspaceHooks.ts';

function fakeDeps(over: Partial<WorkspaceHooksDeps>, calls: string[]): WorkspaceHooksDeps {
  return {
    repair: () => { calls.push('repair'); return {}; },
    claudeCurrent: () => { calls.push('claude'); return true; },
    copilotCurrent: () => { calls.push('copilot'); return true; },
    install: () => { calls.push('install'); },
    ...over,
  };
}

test('repair runs before the install checks, and current hooks are not reinstalled', () => {
  const calls: string[] = [];
  const res = maintainWorkspaceHooks('/w', () => {}, fakeDeps({}, calls));
  assert.deepEqual(calls, ['repair', 'claude', 'copilot']);
  assert.deepEqual(res, { reinstalled: false, warning: undefined });
});

test('a stale Copilot side alone reinstalls', () => {
  const calls: string[] = [];
  const lines: string[] = [];
  const res = maintainWorkspaceHooks('/w', (l) => lines.push(l), fakeDeps({
    copilotCurrent: () => { calls.push('copilot'); return false; },
  }, calls));
  assert.deepEqual(calls, ['repair', 'claude', 'copilot', 'install']);
  assert.equal(res.reinstalled, true);
  assert.ok(lines.some((l) => l.startsWith('Migrating hook commands')));
});

test('a repair error is logged and the install check still runs', () => {
  const calls: string[] = [];
  const lines: string[] = [];
  const res = maintainWorkspaceHooks('/w', (l) => lines.push(l), fakeDeps({
    repair: () => { throw new Error('EACCES'); },
    claudeCurrent: () => { calls.push('claude'); return false; },
  }, calls));
  assert.deepEqual(calls, ['claude', 'install']);
  assert.equal(res.reinstalled, true);
  assert.ok(lines.includes('Hook repair failed: EACCES'));
});

test('the no-node warning from repair is logged and returned', () => {
  const lines: string[] = [];
  const res = maintainWorkspaceHooks('/w', (l) => lines.push(l), fakeDeps({
    repair: () => ({ warning: 'no node' }),
  }, []));
  assert.equal(res.warning, 'no node');
  assert.ok(lines.includes('Hook repair: no node'));
});

test('with the pinned CLI, activation refreshes a stale hook script that the checks leave alone', () => {
  const root = makeTmp('autodev-ext-hooks-');
  const installed = installHooks('project', root);
  if (!installed.installed) {
    // No safe node runtime on this machine: the CLI refuses to install hooks.
    assert.ok(installed.warning);
    return;
  }
  assert.equal(areClaudeHooksInstalled(root), true);
  assert.equal(areCopilotHooksInstalled(root), true);

  const script = path.join(root, '.autodev', 'scripts', 'hook-append.mjs');
  const stale = '// __autodev_hooks_script__ v1\n// old body\n';
  fs.writeFileSync(script, stale);

  // The yes/no checks do not write (autodev-cli 1.10.31 and newer).
  assert.equal(areClaudeHooksInstalled(root), true);
  assert.equal(areCopilotHooksInstalled(root), true);
  assert.equal(fs.readFileSync(script, 'utf8'), stale);

  const lines: string[] = [];
  const res = maintainWorkspaceHooks(root, (l) => lines.push(l));
  assert.equal(res.reinstalled, false);
  assert.equal(fs.readFileSync(script, 'utf8'), hookScriptBodies().append);
});
